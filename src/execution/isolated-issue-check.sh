#!/bin/sh
set -eu

if [ "${1:-}" = --hardcoding ]; then
  # 只为当前只读容器里的工作区允许 Git 扫描文件。
  shift
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0=/workspace npm run check:hardcoding || {
    status=$?
    if [ "${1:-}" = --assertions ]; then printf '\nSOUFLOW_ASSERTIONS null\n'; fi
    exit "$status"
  }
fi

shim_dir="$(mktemp -d)"
trap 'rm -rf "$shim_dir"' EXIT
# 固定真实 Node。被测仓库可能再次启动旧版检查脚本并改写自己的环境变量。
ln -s "$(node -p 'process.execPath')" "$shim_dir/node-bin"
diagnostics="$(dirname "$0")/quality-diagnostics.mjs"
if [ "${1:-}" = --assertions ]; then
  ln -s "$diagnostics" "$shim_dir/assertions.mjs"
fi

# 只给调用 Node 测试运行器的命令加 TAP。其他 Node 进程以及自选报告格式的子测试沿用原参数。
cat > "$shim_dir/node" <<'SOUFLOW_NODE'
#!/bin/sh
node_bin="${0%/*}/node-bin"
test_mode=
for arg do
  case "$arg" in
    --test) test_mode=1 ;;
    --test-reporter|--test-reporter=*) exec "$node_bin" "$@" ;;
    --) break ;;
  esac
done
if [ -n "$test_mode" ]; then
  dir="${0%/*}"
  # 同一次执行产生 TAP 和结构化诊断，禁止用第二次运行的断言解释第一次失败。
  if [ -f "$dir/assertions.mjs" ] && [ "${npm_lifecycle_event:-}" = test ] &&
      { [ "$*" = '--experimental-strip-types --test tests/**/*.test.mts' ] || [ "$*" = '--test tests/**/*.test.mts' ] ||
        [ "$*" = '--experimental-strip-types --test --test-concurrency=2 tests/**/*.test.mts' ] ||
        [ "$*" = '--test --test-concurrency=2 tests/**/*.test.mts' ]; }; then
    exec "$node_bin" --test-reporter=tap --test-reporter-destination=stdout \
      --test-reporter="$dir/assertions.mjs" --test-reporter-destination="$dir/assertions.json" "$@"
  fi
  exec "$node_bin" --test-reporter=tap "$@"
fi
exec "$node_bin" "$@"
SOUFLOW_NODE
chmod +x "$shim_dir/node"
if PATH="$shim_dir:$PATH" npm run check; then
  exit 0
else
  check_status=$?
fi
# 失败后单独取机器报告，不把 info 当阻断，也不把原文带到调度记录中。
if [ -x node_modules/.bin/biome ] && [ -f "$diagnostics" ]; then
  node_modules/.bin/biome lint --reporter=json --max-diagnostics=none src tests > "$shim_dir/biome.json" 2>/dev/null || true
  "$shim_dir/node-bin" "$diagnostics" "$shim_dir/biome.json"
fi
if [ "${1:-}" = --assertions ]; then
  # 前置检查也可能打印历史测试日志，始终追加本次检查的唯一结束标志。
  report="$(cat "$shim_dir/assertions.json" 2>/dev/null)" || report=null
  printf '\nSOUFLOW_ASSERTIONS %s\n' "${report:-null}"
fi
exit "$check_status"
