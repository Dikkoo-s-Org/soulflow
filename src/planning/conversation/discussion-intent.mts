export function isDescriptiveList(before: string) {
  const lines = before.split("\n");
  const listItem = /^[ \t]*(?:[-*+]|\d+[.)、])[ \t]+/u;
  if (!listItem.test(lines.pop() ?? "")) return false;
  // 示例标题约束整个连续列表；空行和前面的列表项都不代表示例已结束。
  while (lines.length) {
    const line = lines.pop() ?? "";
    if (/(?:示例|例子|例如|比如|验收|用例|输入|引文|引用|样例|文案|名称)[^\n。！？；，,]*[：:][^\n]*$/u.test(line)) return true;
    if (line.trim() && !listItem.test(line)) return false;
  }
  return false;
}

// 切换要求需要完整的指令分句。描述系统或其他用户的操作不能改变本轮范围。
export function planningDirective(subject: string) {
  const request = subject.replace(/(?:把|将)(?:本轮|本次|这次)(?:任务|规划|需求)?(?=改为|转为|改成|切换到)/u, "");
  const match = /^(?:本次|本轮|这次|现在|接下来|我|我们|希望|想要|需要|先|请|你|帮我|给我|务必|直接|立即|重新|继续|暂时|只需|仅需|帮忙|\s)*(改为|转为|改成|切换到|开始|进行)?$/u.exec(request);
  if (!request || !match) return undefined;
  return match[1] ? "switch" : "direct";
}

// 只识别明确的本轮限制，不从功能名、验收示例或一般问题推断授权。
// 调用者先屏蔽引文和代码。明确改口回到原规划及交付流程，不授予权限。
export function explicitDiscussionOnly(instruction: string) {
  const directive = (prefix: string) => {
    const subject = prefix.trim().replace(/^(?:但是|不过|但)\s*/u, "");
    return !subject || planningDirective(subject) !== undefined;
  };
  let discussion = false;
  let deferred = false;
  let restricted = false;
  const example = /(?:示例|例子|例如|比如|验收|用例|输入|引文|引用|样例|文案|名称|标题|标签|按钮名|显示名|文字|文本)[^\n。！？；，,]*[：:]/u;
  for (const match of instruction.matchAll(/[^，,。！？；;!?\n]+[，,。！？；;!?\n]?/gu)) {
    const before = instruction.slice(0, match.index);
    const after = instruction.slice(match.index + match[0].length);
    const raw = match[0].replace(/[，,。！？；;!?\n]$/u, "");
    const listPrefix = /^[ \t]*(?:[-*+]|\d+[.)、])[ \t]+/u.exec(raw)?.[0] ?? "";
    const clause = raw.slice(listPrefix.length).trim();
    const context = before.split(/[。！？!?\n]/u).at(-1) ?? "";
    // 标题的同一行与后续示例列表是材料，但列表后独立指令不受标题约束。
    const independent = /^(?:但是|不过|但)?(?:本轮|本次|这次|现在|接下来|请)/u.test(clause);
    if (/[？?]$/u.test(match[0]) || isDescriptiveList(before + listPrefix)
      || (example.test(context) && !independent) || example.test(clause)) continue;
    const only = /^(.*?)(?:只|仅)(?:想|需|要|做|进行)?\s*(?:讨论|聊|分析)(?:一下)?(?:需求|思路|方案|设计|问题|想法|方向)?(?:吧|就行|即可)?$/u.exec(clause);
    const first = /^(.*?)先(?:聊|讨论|分析)(?:一下)?(?:需求|思路|方案|设计|问题|想法|方向)(?:吧)?$/u.exec(clause);
    if (only && directive(only[1] ?? "")) {
      discussion = restricted = true;
      continue;
    }
    if (first && directive(first[1] ?? "")) {
      discussion = true;
      restricted ||= deferred;
      continue;
    }
    const defer = /^(.*?)(?:没有急着说|没有急着|不急着|不着急|不需要|不用|不要|不|别|尚未决定)\s*(?:现在|说|开始|进行|实际|直接)*(?:开工|开发|实现|写代码|建单|派发)(?:吧|了)?$/u.exec(clause);
    if (defer && directive(defer[1] ?? "")) {
      deferred = true;
      restricted ||= discussion;
      continue;
    }
    // 问句可能跨逗号；“开发环境”等名词也不是执行命令。
    const sentenceTail = match[0] + (/[,，]$/u.test(match[0]) ? /^.*?[。！？!?\n]|^.*$/u.exec(after)?.[0] ?? "" : "");
    const question = /[？?]/u.test(sentenceTail)
      || /(?:如何|怎么|为什么|为何|是否|能否|有没有|有哪些|什么问题|会不会|吗|么|的话)/u.test(clause);
    const resume = /^(.*?)(?:开工|开发(?!环境|工具|计划|文档|流程|人员|阶段)|实现|写代码|建单|派发|修复|新增|修改|添加|交付)(.*)$/u.exec(clause);
    const deep = /^(.*?)(?:(?:深度|深入|完整)规划|输出\s*PRD)/iu.exec(clause);
    const affirmative = (prefix: string) => {
      const normalized = prefix.trim().replace(/^(?:然后|那就|但|不过|确认|同意)\s*/u, "");
      return !!normalized && directive(normalized) && /请|帮我|务必|直接|立即|开始|继续|改为|改成|切换到|转为/u.test(normalized);
    };
    // 否定或暂缓的谓语可以跟在具体开发对象之后；讨论完整规划同样不能据此恢复交付。
    const premature = /(?:为时过早|太早|不合适|不明智|不合理|不应该|尚未准备好|还没准备好|还不合适|需要多久|会不会|的话)(?:吧|了|呢)?$/u.test(clause);
    const planSwitch = deep && !premature && !/[？?]/u.test(sentenceTail) && affirmative(deep[1] ?? "") && (planningDirective((deep[1] ?? "").trim()) === "switch"
      || /请|帮我|务必/u.test(deep[1] ?? ""));
    if ((restricted || deferred) && ((resume && !question && !premature && affirmative(resume[1] ?? "")) || planSwitch)) {
      discussion = deferred = restricted = false;
    }
  }
  return restricted;
}
