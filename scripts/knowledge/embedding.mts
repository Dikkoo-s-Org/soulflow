import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Tokenizer } from "@huggingface/tokenizers";
import { InferenceSession, Tensor } from "onnxruntime-node";

// 固定词表和权重，避免同名模型更新后把不兼容的向量放进同一组对照。
export const encoderId = "Xenova/bge-small-zh-v1.5@75c43b069aac4d136ba6bc1122f995fedcfd2781/q8";
const hashes = {
  "tokenizer.json": "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
  "tokenizer_config.json": "e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a",
  "onnx/model_quantized.onnx": "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc",
};

export async function localEncoder(folder: string) {
  async function checked(name: keyof typeof hashes) {
    const bytes = await readFile(join(folder, name));
    if (createHash("sha256").update(bytes).digest("hex") !== hashes[name]) throw Error(`模型文件不匹配：${name}`);
    return bytes;
  }
  const tokenizer = new Tokenizer(JSON.parse((await checked("tokenizer.json")).toString()),
    JSON.parse((await checked("tokenizer_config.json")).toString()));
  const session = await InferenceSession.create(await checked("onnx/model_quantized.onnx"), { executionProviders: ["cpu"] });
  async function encode(text: string, query: boolean) {
    if (!text.trim()) throw Error("不能编码空文本");
    const { ids } = tokenizer.encode(query ? `为这个句子生成表示以用于检索相关文章：${text}` : text);
    if (ids.length > 512) throw Error("样本超过模型窗口");
    const tensor = (values: number[]) => new Tensor("int64", BigInt64Array.from(values.map(BigInt)), [1, ids.length]);
    const { last_hidden_state: output } = await session.run({
      input_ids: tensor(ids), attention_mask: tensor(ids.map(() => 1)), token_type_ids: tensor(ids.map(() => 0)),
    });
    if (output?.dims[2] !== 512 || !(output.data instanceof Float32Array)) throw Error("模型输出维度异常");
    // BGE 使用首个标记的向量；pgvector 计算余弦距离时会按向量长度归一化。
    const vector = Array.from(output.data.subarray(0, 512));
    if (!vector.every(Number.isFinite) || !Math.hypot(...vector)) throw Error("无效向量");
    return JSON.stringify(vector);
  }
  return { encode, close: () => session.release() };
}
