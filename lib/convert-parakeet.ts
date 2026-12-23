// Converts a NeMo Parakeet TDT checkpoint (.nemo) into transcribe.cpp's GGUF, quantized to Q8_0, with no Python: a
// port of transcribe.cpp 0.4.1's scripts/convert-parakeet.py followed by its `transcribe-quantize --quant Q8_0`. For
// TranscribePsy2 0.6B (#113) the file it writes is the same, byte for byte, as theirs (docs/models.md).
//
// Its makers publish a GGUF only for their own engine (qvac-fabric-speech.cpp, `general.architecture = parakeet-ctc`),
// which transcribe.cpp refuses as an unsupported architecture; the .nemo checkpoint is the source both are made from.
// The port covers the one layout it is used for, that of Parakeet TDT 0.6B v3 and its fine-tunes: a FastConformer
// encoder without biases, BatchNorm in the conv module, full attention, an LSTM predictor and a TDT joint. Anything
// else in the checkpoint's config is refused instead of converted wrongly.
//
// A .nemo is a tar archive: model_config.yaml, the SentencePiece tokenizer and model_weights.ckpt, which is PyTorch's
// zip format (a pickled state dict whose tensors point into stored, uncompressed members). Each tensor is read from
// its place in the file, so the 2.6 GB checkpoint is never in memory at once.
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { ParakeetConvert } from '../types/model.ts';

// ---------- reading the archive ----------

/** Where a member's bytes are, in the .nemo file. */
export type Member = { offset: number; size: number };

async function readAt(fh: FileHandle, offset: number, length: number) {
  const buf = Buffer.alloc(length);
  for (let done = 0; done < length;) {
    const { bytesRead } = await fh.read(buf, done, length - done, offset + done);
    if (!bytesRead) throw new Error('The checkpoint ends early: the download is incomplete');
    done += bytesRead;
  }
  return buf;
}

/** The files of an uncompressed tar archive, by name without a leading "./". */
export async function tarMembers(fh: FileHandle): Promise<Map<string, Member>> {
  const members = new Map<string, Member>();
  const { size: total } = await fh.stat();
  let longName: string | null = null;
  for (let pos = 0; pos + 512 <= total;) {
    const h = await readAt(fh, pos, 512);
    if (h.every((b) => b === 0)) break; // the end-of-archive blocks
    const field = (start: number, length: number) => h.toString('utf8', start, start + length).replace(/\0[\s\S]*$/, '');
    if (h[124] & 0x80) throw new Error('A member of the checkpoint is too large for this reader (over 8 GB)');
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const type = field(156, 1) || '0';
    const prefix = field(257, 5) === 'ustar' ? field(345, 155) : '';
    const name = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    const data = pos + 512;
    if (type === 'L') {
      longName = (await readAt(fh, data, size)).toString('utf8').replace(/\0[\s\S]*$/, ''); // GNU long name
    } else {
      if (type === '0') members.set(name.replace(/^(\.\/)+/, ''), { offset: data, size });
      longName = null;
    }
    pos = data + Math.ceil(size / 512) * 512;
  }
  return members;
}

/** The members of a zip archive stored at `zip` inside the file. Only stored (uncompressed) members, as PyTorch writes. */
export async function zipMembers(fh: FileHandle, zip: Member): Promise<Map<string, Member>> {
  const tailLength = Math.min(zip.size, 22 + 0xffff);
  const tail = await readAt(fh, zip.offset + zip.size - tailLength, tailLength);
  const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('model_weights.ckpt is not a zip archive');
  let count = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) { // ZIP64: the real values are in its record
    const locator = eocd - 20;
    if (locator < 0 || tail.readUInt32LE(locator) !== 0x07064b50) throw new Error('model_weights.ckpt: ZIP64 locator missing');
    const record = await readAt(fh, zip.offset + Number(tail.readBigUInt64LE(locator + 8)), 56);
    if (record.readUInt32LE(0) !== 0x06064b50) throw new Error('model_weights.ckpt: ZIP64 record missing');
    count = Number(record.readBigUInt64LE(32));
    cdSize = Number(record.readBigUInt64LE(40));
    cdOffset = Number(record.readBigUInt64LE(48));
  }
  const cd = await readAt(fh, zip.offset + cdOffset, cdSize);
  const members = new Map<string, Member>();
  for (let p = 0, i = 0; i < count; i++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('model_weights.ckpt: damaged central directory');
    const method = cd.readUInt16LE(p + 10);
    let size = cd.readUInt32LE(p + 24);
    let local = cd.readUInt32LE(p + 42);
    const nameLength = cd.readUInt16LE(p + 28);
    const extraLength = cd.readUInt16LE(p + 30);
    const commentLength = cd.readUInt16LE(p + 32);
    const name = cd.toString('utf8', p + 46, p + 46 + nameLength);
    // ZIP64 extra field: the 64-bit sizes and offset, for each 32-bit one that is saturated, in this order.
    for (let e = p + 46 + nameLength; e + 4 <= p + 46 + nameLength + extraLength;) {
      const id = cd.readUInt16LE(e);
      const length = cd.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff) { size = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (cd.readUInt32LE(p + 20) === 0xffffffff) q += 8; // the compressed size: the same, stored
        if (local === 0xffffffff) local = Number(cd.readBigUInt64LE(q));
      }
      e += 4 + length;
    }
    if (method !== 0) throw new Error(`model_weights.ckpt: ${name} is compressed, which PyTorch never does`);
    const header = await readAt(fh, zip.offset + local, 30);
    const data = zip.offset + local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    members.set(name, { offset: data, size });
    p += 46 + nameLength + extraLength + commentLength;
  }
  return members;
}

// ---------- the pickled state dict ----------

const DTYPES: Record<string, { name: string; bytes: number }> = {
  FloatStorage: { name: 'F32', bytes: 4 },
  HalfStorage: { name: 'F16', bytes: 2 },
  BFloat16Storage: { name: 'BF16', bytes: 2 },
  DoubleStorage: { name: 'F64', bytes: 8 },
  LongStorage: { name: 'I64', bytes: 8 },
  IntStorage: { name: 'I32', bytes: 4 },
  ByteStorage: { name: 'U8', bytes: 1 },
  BoolStorage: { name: 'BOOL', bytes: 1 },
};

/** A tensor of the state dict: its storage member (`archive/data/<key>`), element type, offset in elements and shape. */
export type TensorRef = { key: string; dtype: string; bytes: number; offset: number; shape: number[] };

type Global = { global: string };
const isGlobal = (x: unknown): x is Global => typeof x === 'object' && x !== null && 'global' in x;

/**
 * Reads PyTorch's data.pkl as far as a state dict needs: dicts of tensors rebuilt by torch._utils._rebuild_tensor_v2
 * from persistent storages. Any other object in it is refused.
 */
export function readStateDict(pkl: Buffer): Map<string, TensorRef> {
  const stack: any[] = [];
  const marks: number[] = [];
  const memo = new Map<number, any>();
  const popMark = () => stack.splice(marks.pop() as number);
  const call = (fn: unknown, args: any[]) => {
    if (!isGlobal(fn)) throw new Error('model_weights.ckpt: unexpected call in the pickle');
    if (fn.global === 'collections OrderedDict') return new Map();
    if (fn.global === 'torch._utils _rebuild_tensor_v2') {
      const [storage, offset, shape, stride] = args;
      const contiguous = shape.reduceRight((acc: number[], d: number, i: number) => {
        acc[i] = i === shape.length - 1 ? 1 : acc[i + 1] * shape[i + 1];
        return acc;
      }, [] as number[]);
      if (shape.some((d: number, i: number) => d > 1 && stride[i] !== contiguous[i])) throw new Error('model_weights.ckpt: a tensor is not contiguous');
      return { ...storage, offset, shape: [...shape] } as TensorRef;
    }
    throw new Error(`model_weights.ckpt: unexpected object ${fn.global} in the pickle`);
  };
  for (let p = 0; p < pkl.length;) {
    const op = pkl[p++];
    switch (op) {
      case 0x80: p++; break; // PROTO
      case 0x95: p += 8; break; // FRAME
      case 0x2e: { // STOP
        const top = stack.pop();
        if (!(top instanceof Map)) throw new Error('model_weights.ckpt: the pickle is not a state dict');
        return new Map([...top].filter(([, v]) => v && typeof v === 'object' && 'key' in v));
      }
      case 0x7d: stack.push(new Map()); break; // EMPTY_DICT
      case 0x5d: stack.push([]); break; // EMPTY_LIST
      case 0x29: stack.push([]); break; // EMPTY_TUPLE
      case 0x28: marks.push(stack.length); break; // MARK
      case 0x74: stack.push(popMark()); break; // TUPLE
      case 0x85: stack.push(stack.splice(-1)); break; // TUPLE1
      case 0x86: stack.push(stack.splice(-2)); break; // TUPLE2
      case 0x87: stack.push(stack.splice(-3)); break; // TUPLE3
      case 0x4e: stack.push(null); break; // NONE
      case 0x88: stack.push(true); break; // NEWTRUE
      case 0x89: stack.push(false); break; // NEWFALSE
      case 0x4b: stack.push(pkl[p]); p += 1; break; // BININT1
      case 0x4d: stack.push(pkl.readUInt16LE(p)); p += 2; break; // BININT2
      case 0x4a: stack.push(pkl.readInt32LE(p)); p += 4; break; // BININT
      case 0x8a: { // LONG1
        const n = pkl[p++];
        let v = 0n;
        for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(pkl[p + i]);
        if (n && pkl[p + n - 1] & 0x80) v -= 1n << BigInt(8 * n);
        stack.push(Number(v));
        p += n;
        break;
      }
      case 0x47: stack.push(pkl.readDoubleBE(p)); p += 8; break; // BINFLOAT
      case 0x58: { const n = pkl.readUInt32LE(p); stack.push(pkl.toString('utf8', p + 4, p + 4 + n)); p += 4 + n; break; } // BINUNICODE
      case 0x8c: { const n = pkl[p]; stack.push(pkl.toString('utf8', p + 1, p + 1 + n)); p += 1 + n; break; } // SHORT_BINUNICODE
      case 0x63: { // GLOBAL: "module\nname\n"
        const end1 = pkl.indexOf(0x0a, p);
        const end2 = pkl.indexOf(0x0a, end1 + 1);
        stack.push({ global: `${pkl.toString('utf8', p, end1)} ${pkl.toString('utf8', end1 + 1, end2)}` });
        p = end2 + 1;
        break;
      }
      case 0x93: { const [mod, name] = stack.splice(-2); stack.push({ global: `${mod} ${name}` }); break; } // STACK_GLOBAL
      case 0x71: memo.set(pkl[p], stack.at(-1)); p += 1; break; // BINPUT
      case 0x72: memo.set(pkl.readUInt32LE(p), stack.at(-1)); p += 4; break; // LONG_BINPUT
      case 0x94: memo.set(memo.size, stack.at(-1)); break; // MEMOIZE
      case 0x68: stack.push(memo.get(pkl[p])); p += 1; break; // BINGET
      case 0x6a: stack.push(memo.get(pkl.readUInt32LE(p))); p += 4; break; // LONG_BINGET
      case 0x52: { const args = stack.pop(); const fn = stack.pop(); stack.push(call(fn, args)); break; } // REDUCE
      case 0x62: stack.pop(); break; // BUILD: a dict's attributes (state_dict's _metadata), not needed
      case 0x51: { // BINPERSID: ('storage', torch.FloatStorage, key, location, numel)
        const [kind, type, key] = stack.pop();
        const dtype = isGlobal(type) ? DTYPES[type.global.replace(/^torch /, '')] : undefined;
        if (kind !== 'storage' || !dtype) throw new Error('model_weights.ckpt: unexpected storage in the pickle');
        stack.push({ key: String(key), dtype: dtype.name, bytes: dtype.bytes });
        break;
      }
      case 0x73: { const [k, v] = stack.splice(-2); (stack.at(-1) as Map<string, any>).set(k, v); break; } // SETITEM
      case 0x75: { // SETITEMS
        const items = popMark();
        const dict = stack.at(-1) as Map<string, any>;
        for (let i = 0; i < items.length; i += 2) dict.set(items[i], items[i + 1]);
        break;
      }
      case 0x61: { const v = stack.pop(); stack.at(-1).push(v); break; } // APPEND
      case 0x65: { const items = popMark(); stack.at(-1).push(...items); break; } // APPENDS
      default: throw new Error(`model_weights.ckpt: pickle opcode 0x${op.toString(16)} is not supported`);
    }
  }
  throw new Error('model_weights.ckpt: the pickle has no end');
}

// ---------- the SentencePiece tokenizer ----------

const PIECE = { NORMAL: 1, UNKNOWN: 2, CONTROL: 3, USER_DEFINED: 4, UNUSED: 5, BYTE: 6 };

/** The pieces of a SentencePiece model (its protobuf ModelProto), and its unknown, start and end pieces. */
export function readSentencePiece(proto: Buffer) {
  const varint = (buf: Buffer, p: number): [bigint, number] => {
    let v = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const b = buf[p++];
      v |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return [v, p];
    }
  };
  /** The fields of one message: [field number, wire type, value or byte range]. */
  function* fields(buf: Buffer, start: number, end: number): Generator<[number, number, bigint | [number, number]]> {
    for (let p = start; p < end;) {
      const [key, next] = varint(buf, p);
      const field = Number(key >> 3n);
      const wire = Number(key & 7n);
      p = next;
      if (wire === 0) { const [v, q] = varint(buf, p); p = q; yield [field, wire, v]; }
      else if (wire === 1) { yield [field, wire, [p, p + 8]]; p += 8; }
      else if (wire === 2) { const [n, q] = varint(buf, p); yield [field, wire, [q, q + Number(n)]]; p = q + Number(n); }
      else if (wire === 5) { yield [field, wire, [p, p + 4]]; p += 4; }
      else throw new Error('The tokenizer model is not a SentencePiece model');
    }
  }
  const pieces: { piece: string; score: Buffer; type: number }[] = [];
  const special = { unk: '<unk>', bos: '<s>', eos: '</s>' };
  for (const [field, , value] of fields(proto, 0, proto.length)) {
    if (field === 1 && Array.isArray(value)) { // SentencePiece { piece = 1; score = 2; type = 3 }
      const piece: { piece: string; score: Buffer; type: number } = { piece: '', score: Buffer.alloc(4), type: PIECE.NORMAL };
      for (const [f, , v] of fields(proto, ...value)) {
        if (f === 1 && Array.isArray(v)) piece.piece = proto.toString('utf8', ...v);
        else if (f === 2 && Array.isArray(v)) piece.score = proto.subarray(...v);
        else if (f === 3 && typeof v === 'bigint') piece.type = Number(v);
      }
      pieces.push(piece);
    } else if (field === 2 && Array.isArray(value)) { // TrainerSpec: unk_piece = 45, bos_piece = 46, eos_piece = 47
      for (const [f, , v] of fields(proto, ...value)) {
        if (Array.isArray(v) && f >= 45 && f <= 47) special[(['unk', 'bos', 'eos'] as const)[f - 45]] = proto.toString('utf8', ...v);
      }
    }
  }
  // As SentencePieceProcessor's unk_id(), bos_id() and eos_id(): the piece, if it exists with the right type.
  const find = (piece: string, type: number) => pieces.findIndex((p) => p.piece === piece && p.type === type);
  return { pieces, unk: find(special.unk, PIECE.UNKNOWN), bos: find(special.bos, PIECE.CONTROL), eos: find(special.eos, PIECE.CONTROL) };
}

// ---------- the config ----------

/**
 * One value of a NeMo model_config.yaml by its dotted path: a scalar as written, or a list (block or [flow] style) as
 * an array of its items' text. Enough YAML for the keys read here; undefined when the key is missing.
 */
export function yamlValue(text: string, keyPath: string): string | string[] | undefined {
  const lines = text.split('\n');
  let from = 0;
  let parentIndent = -1;
  const keys = keyPath.split('.');
  for (let depth = 0; depth < keys.length; depth++) {
    let blockIndent = -1;
    let found = -1;
    for (let i = from; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trimStart();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = line.length - trimmed.length;
      if (indent <= parentIndent) break; // past the end of the parent's block
      if (blockIndent < 0) blockIndent = indent;
      if (indent !== blockIndent || !trimmed.startsWith(`${keys[depth]}:`)) continue;
      found = i;
      break;
    }
    if (found < 0) return undefined;
    const line = lines[found];
    const indent = line.length - line.trimStart().length;
    const rest = line.trimStart().slice(keys[depth].length + 1).trim();
    if (depth < keys.length - 1) {
      from = found + 1;
      parentIndent = indent;
      continue;
    }
    if (rest.startsWith('[')) return rest.slice(1, rest.lastIndexOf(']')).split(',').map((s) => s.trim()).filter(Boolean);
    if (rest) return rest.replace(/^(['"])(.*)\1$/, '$2');
    const items: string[] = []; // a block list, at the key's indent or deeper
    for (let i = found + 1; i < lines.length; i++) {
      const trimmed = lines[i].trimStart();
      if (!trimmed) continue;
      if (lines[i].length - trimmed.length < indent || !trimmed.startsWith('- ')) break;
      items.push(trimmed.slice(2).trim());
    }
    return items.length ? items : '';
  }
  return undefined;
}

// ---------- writing the GGUF ----------

const GGUF_TYPE = { UINT32: 4, INT32: 5, FLOAT32: 6, BOOL: 7, STRING: 8, ARRAY: 9 } as const;
const GGML_TYPE = { F32: 0, F16: 1, Q8_0: 8 } as const;
type GgmlType = keyof typeof GGML_TYPE;
const ALIGNMENT = 32;
const LLAMA_FTYPE_MOSTLY_Q8_0 = 7;

type Kv = [string, 'u32' | 'i32' | 'f32' | 'bool' | 'str', number | boolean | string]
  | [string, 'str[]', string[]] | [string, 'i32[]', number[]] | [string, 'f32[]', Buffer[]];

function encodeKvs(kvs: Kv[]) {
  const parts: Buffer[] = [];
  const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
  const u64 = (v: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
  const str = (s: string) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u64(b.length), b]); };
  const scalar = (type: string, v: any) => {
    if (type === 'u32') return [u32(GGUF_TYPE.UINT32), u32(v)];
    if (type === 'i32') { const b = Buffer.alloc(4); b.writeInt32LE(v); return [u32(GGUF_TYPE.INT32), b]; }
    if (type === 'f32') { const b = Buffer.alloc(4); b.writeFloatLE(v); return [u32(GGUF_TYPE.FLOAT32), b]; }
    if (type === 'bool') return [u32(GGUF_TYPE.BOOL), Buffer.from([v ? 1 : 0])];
    return [u32(GGUF_TYPE.STRING), str(v)];
  };
  for (const [key, type, value] of kvs) {
    parts.push(str(key));
    if (type === 'str[]') parts.push(u32(GGUF_TYPE.ARRAY), u32(GGUF_TYPE.STRING), u64(value.length), ...value.map(str));
    else if (type === 'i32[]') parts.push(u32(GGUF_TYPE.ARRAY), u32(GGUF_TYPE.INT32), u64(value.length), Buffer.from(new Int32Array(value).buffer));
    else if (type === 'f32[]') parts.push(u32(GGUF_TYPE.ARRAY), u32(GGUF_TYPE.FLOAT32), u64(value.length), ...value);
    else parts.push(...scalar(type, value));
  }
  return Buffer.concat(parts);
}

const f32 = new Float32Array(1);
const f32Bits = new Uint32Array(f32.buffer);

/** IEEE half precision of a float, rounded to nearest even (ggml's GGML_FP32_TO_FP16). */
export function toHalf(value: number) {
  f32[0] = value;
  const x = f32Bits[0];
  const sign = (x >>> 16) & 0x8000;
  const exponent = ((x >>> 23) & 0xff) - 127 + 15;
  let mantissa = x & 0x7fffff;
  if (exponent === 0xff - 127 + 15) return sign | 0x7c00 | (mantissa ? 0x200 : 0); // infinity, NaN
  if (exponent >= 0x1f) return sign | 0x7c00;
  if (exponent <= 0) { // a subnormal half, or zero
    if (exponent < -10) return sign;
    mantissa |= 0x800000;
    const shift = 14 - exponent;
    const half = 1 << (shift - 1);
    const rest = mantissa & ((1 << shift) - 1);
    let h = mantissa >>> shift;
    if (rest > half || (rest === half && h & 1)) h++;
    return sign | h;
  }
  let h = (exponent << 10) | (mantissa >>> 13);
  const rest = mantissa & 0x1fff;
  if (rest > 0x1000 || (rest === 0x1000 && h & 1)) h++; // a carry into the exponent is right: it rounds up to it
  return sign | h;
}

const roundAway = (v: number) => (v < 0 ? -Math.floor(-v + 0.5) : Math.floor(v + 0.5)); // C's roundf

/** ggml's Q8_0 (quantize_row_q8_0_ref): blocks of 32, each a half-precision scale and 32 signed bytes, in float math. */
export function quantizeQ8_0(x: Float32Array) {
  const out = Buffer.alloc((x.length / 32) * 34);
  const q = new Int8Array(out.buffer, out.byteOffset, out.length);
  for (let b = 0, o = 0; b < x.length; b += 32, o += 34) {
    let amax = 0;
    for (let j = 0; j < 32; j++) amax = Math.max(amax, Math.abs(x[b + j]));
    const d = Math.fround(amax / 127);
    const id = d ? Math.fround(1 / d) : 0;
    out.writeUInt16LE(toHalf(d), o);
    for (let j = 0; j < 32; j++) q[o + 2 + j] = roundAway(Math.fround(x[b + j] * id));
  }
  return out;
}

function toHalves(x: Float32Array) {
  const out = Buffer.alloc(x.length * 2);
  for (let i = 0; i < x.length; i++) out.writeUInt16LE(toHalf(x[i]), i * 2);
  return out;
}

/** One tensor of the GGUF: its NeMo source (two are summed: the LSTM's biases), ggml shape (ne) and type. */
type Plan = { name: string; sources: string[]; ne: number[]; type: GgmlType };

const bytesOf = (p: Plan) => {
  const n = p.ne.reduce((a, b) => a * b, 1);
  return p.type === 'F32' ? n * 4 : p.type === 'F16' ? n * 2 : (n / 32) * 34;
};
const align = (n: number) => Math.ceil(n / ALIGNMENT) * ALIGNMENT;

// NeMo -> transcribe.cpp names of an encoder block, with the Q8_0 preset's type for each (transcribe-quantize's policy:
// linear weights Q8_0, the 1x1 pointwise convs F16, norms, biases, positional biases and other convs F32).
const BLOCK: [string, string, GgmlType][] = [
  ['norm_feed_forward1.weight', 'norm_ff1.weight', 'F32'],
  ['norm_feed_forward1.bias', 'norm_ff1.bias', 'F32'],
  ['feed_forward1.linear1.weight', 'ff1.linear1.weight', 'Q8_0'],
  ['feed_forward1.linear2.weight', 'ff1.linear2.weight', 'Q8_0'],
  ['norm_self_att.weight', 'norm_attn.weight', 'F32'],
  ['norm_self_att.bias', 'norm_attn.bias', 'F32'],
  ['self_attn.linear_q.weight', 'attn.linear_q.weight', 'Q8_0'],
  ['self_attn.linear_k.weight', 'attn.linear_k.weight', 'Q8_0'],
  ['self_attn.linear_v.weight', 'attn.linear_v.weight', 'Q8_0'],
  ['self_attn.linear_out.weight', 'attn.linear_out.weight', 'Q8_0'],
  ['self_attn.linear_pos.weight', 'attn.linear_pos.weight', 'Q8_0'],
  ['self_attn.pos_bias_u', 'attn.pos_bias_u', 'F32'],
  ['self_attn.pos_bias_v', 'attn.pos_bias_v', 'F32'],
  ['norm_conv.weight', 'norm_conv.weight', 'F32'],
  ['norm_conv.bias', 'norm_conv.bias', 'F32'],
  ['conv.pointwise_conv1.weight', 'conv.pointwise1.weight', 'F16'],
  ['conv.depthwise_conv.weight', 'conv.depthwise.weight', 'F32'],
  ['conv.pointwise_conv2.weight', 'conv.pointwise2.weight', 'F16'],
  ['conv.batch_norm.weight', 'conv.bn.weight', 'F32'],
  ['conv.batch_norm.bias', 'conv.bn.bias', 'F32'],
  ['norm_feed_forward2.weight', 'norm_ff2.weight', 'F32'],
  ['norm_feed_forward2.bias', 'norm_ff2.bias', 'F32'],
  ['feed_forward2.linear1.weight', 'ff2.linear1.weight', 'Q8_0'],
  ['feed_forward2.linear2.weight', 'ff2.linear2.weight', 'Q8_0'],
  ['norm_out.weight', 'norm_out.weight', 'F32'],
  ['norm_out.bias', 'norm_out.bias', 'F32'],
  ['conv.batch_norm.running_mean', 'conv.bn.running_mean', 'F32'],
  ['conv.batch_norm.running_var', 'conv.bn.running_var', 'F32'],
];

/** The 25 languages of Parakeet TDT 0.6B v3 and its fine-tunes, in transcribe.cpp's order. */
export const PARAKEET_V3_LANGUAGES = ['bg', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'de', 'el', 'hu', 'it', 'lv', 'lt', 'mt', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'es', 'sv', 'uk'];

/**
 * nemo: the .nemo checkpoint; out: the GGUF to write (Q8_0); spec: what the GGUF says about the model (general.*).
 * Throws, writing nothing useful, on a checkpoint of another layout.
 */
export async function convertNemoParakeet({ nemo, out, spec, onProgress = () => {} }: { nemo: string; out: string; spec: ParakeetConvert; onProgress?: (fraction: number) => void }) {
  const src = await fs.promises.open(nemo, 'r');
  try {
    const magic = await readAt(src, 0, 2);
    if (magic[0] === 0x1f && magic[1] === 0x8b) throw new Error('The checkpoint is a compressed .nemo (tar.gz), which this converter does not read');
    const members = await tarMembers(src);
    const member = (suffix: string) => {
      const found = [...members].find(([name]) => name === suffix || name.endsWith(`_${suffix}`) || name.endsWith(`/${suffix}`));
      if (!found) throw new Error(`The checkpoint has no ${suffix}`);
      return found[1];
    };
    const config = (await readAt(src, member('model_config.yaml').offset, member('model_config.yaml').size)).toString('utf8');
    const tokenizer = readSentencePiece(await readAt(src, member('tokenizer.model').offset, member('tokenizer.model').size));
    const zip = await zipMembers(src, member('model_weights.ckpt'));
    const pklName = [...zip.keys()].find((n) => n.endsWith('/data.pkl'));
    if (!pklName) throw new Error('model_weights.ckpt has no data.pkl');
    const prefix = pklName.slice(0, -'data.pkl'.length);
    const byteorder = zip.get(`${prefix}byteorder`);
    if (byteorder && (await readAt(src, byteorder.offset, byteorder.size)).toString() !== 'little') throw new Error('model_weights.ckpt is big-endian');
    const pkl = zip.get(pklName) as Member;
    const tensors = readStateDict(await readAt(src, pkl.offset, pkl.size));

    // Hyperparameters, from the config as convert-parakeet.py reads them.
    const cfg = (key: string) => {
      const v = yamlValue(config, key);
      if (v === undefined || Array.isArray(v)) throw new Error(`The checkpoint's config has no ${key}`);
      return v;
    };
    const int = (key: string) => Number.parseInt(cfg(key), 10);
    const list = (key: string) => yamlValue(config, key);
    const expect = (ok: boolean, what: string) => {
      if (!ok) throw new Error(`Not a checkpoint this converter knows: ${what}`);
    };
    expect(cfg('preprocessor._target_').includes('MelSpectrogram'), 'a preprocessor other than mel');
    expect((yamlValue(config, 'encoder.att_context_style') ?? 'regular') === 'regular', 'local or streaming attention');
    expect(['', undefined].includes(list('encoder.att_context_size') as any) || String(list('encoder.att_context_size')) === '-1,-1', 'limited attention context');
    expect((yamlValue(config, 'encoder.conv_norm_type') ?? 'batch_norm') === 'batch_norm', 'a conv norm other than BatchNorm');
    expect(['null', undefined].includes(yamlValue(config, 'encoder.conv_context_size') as any), 'a custom conv context');
    expect(yamlValue(config, 'decoding.model_type') === 'tdt', 'not a TDT model');
    expect(['per_feature'].includes(cfg('preprocessor.normalize')), 'a feature normalization other than per_feature');
    const nLayers = int('encoder.n_layers');
    const dModel = int('encoder.d_model');
    const vocab = int('decoder.vocab_size');
    const predHidden = int('decoder.prednet.pred_hidden');
    const predLayers = int('decoder.prednet.pred_rnn_layers');
    const jointHidden = int('joint.jointnet.joint_hidden');
    const durations = (list('decoding.durations') as string[] | undefined)?.map(Number) ?? [];
    const extra = int('joint.num_extra_outputs');
    expect(durations.length === extra && durations.length > 0, 'its TDT durations do not match the joint');
    expect(!tensors.has('encoder.layers.0.feed_forward1.linear1.bias'), 'an encoder with biases');
    expect(!tensors.has(`encoder.layers.${nLayers}.norm_out.weight`) && tensors.has(`encoder.layers.${nLayers - 1}.norm_out.weight`), 'its layer count does not match its weights');
    expect(tokenizer.pieces.length === vocab, `its tokenizer has ${tokenizer.pieces.length} pieces, its decoder ${vocab}`);
    const sampleRate = int('preprocessor.sample_rate');
    const kernel = int('encoder.conv_kernel_size');
    const maxSymbols = Number.parseInt(String(yamlValue(config, 'decoding.greedy.max_symbols') ?? ''), 10) || 10;

    // The tensors, in convert-parakeet.py's order.
    const plan: Plan[] = [];
    const add = (sources: string[], name: string, type: GgmlType) => {
      const t = tensors.get(sources[0]);
      if (!t) throw new Error(`The checkpoint has no ${sources[0]}`);
      plan.push({ name, sources, ne: [...t.shape].reverse(), type });
    };
    for (const i of [0, 2, 3, 5, 6]) {
      add([`encoder.pre_encode.conv.${i}.weight`], `enc.pre_encode.conv.${i}.weight`, 'F32');
      add([`encoder.pre_encode.conv.${i}.bias`], `enc.pre_encode.conv.${i}.bias`, 'F32');
    }
    add(['encoder.pre_encode.out.weight'], 'enc.pre_encode.out.weight', 'Q8_0');
    add(['encoder.pre_encode.out.bias'], 'enc.pre_encode.out.bias', 'F32');
    for (let i = 0; i < nLayers; i++) {
      for (const [nemoName, name, type] of BLOCK) add([`encoder.layers.${i}.${nemoName}`], `enc.blocks.${i}.${name}`, type);
    }
    add(['decoder.prediction.embed.weight'], 'pred.embed.weight', 'Q8_0');
    for (let i = 0; i < predLayers; i++) {
      const lstm = `decoder.prediction.dec_rnn.lstm`;
      add([`${lstm}.weight_ih_l${i}`], `pred.lstm.${i}.Wx`, 'Q8_0');
      add([`${lstm}.weight_hh_l${i}`], `pred.lstm.${i}.Wh`, 'Q8_0');
      add([`${lstm}.bias_ih_l${i}`, `${lstm}.bias_hh_l${i}`], `pred.lstm.${i}.bias`, 'F32'); // one bias: their sum
    }
    for (const [nemoName, name] of [['joint.enc', 'joint.enc'], ['joint.pred', 'joint.pred'], ['joint.joint_net.2', 'joint.out']]) {
      add([`${nemoName}.weight`], `${name}.weight`, 'Q8_0');
      add([`${nemoName}.bias`], `${name}.bias`, 'F32');
    }
    const embed = tensors.get('decoder.prediction.embed.weight') as TensorRef;
    const jointOut = tensors.get('joint.joint_net.2.weight') as TensorRef;
    expect(embed.shape[0] === vocab + 1 && embed.shape[1] === predHidden, 'its predictor does not match its vocabulary');
    expect(jointOut.shape[0] === vocab + 1 + extra, 'its joint does not match its vocabulary');
    for (const p of plan) {
      if (p.type === 'Q8_0' && p.ne[0] % 32) p.type = 'F16'; // no whole blocks (not the case in this layout)
      for (const s of p.sources) if (tensors.get(s)?.dtype !== 'F32') throw new Error(`${s} is not float32`);
    }
    // Every tensor left out is one the converter drops too: the preprocessor's tables (transcribe.cpp computes them),
    // BatchNorm's batch counters and TranscribePsy2's clean mode, an optional adapter that edits the text.
    const used = new Set(plan.flatMap((p) => p.sources));
    const left = [...tensors.keys()].filter((k) => !used.has(k) && !/^preprocessor\.|\.num_batches_tracked$|^clean_mode\./.test(k));
    if (left.length) throw new Error(`The checkpoint has weights this converter does not know: ${left.slice(0, 3).join(', ')}`);

    // Metadata, in the order transcribe-quantize leaves it: the scalars, then the tokenizer's tables.
    const tokens = tokenizer.pieces.map((p) => p.piece).concat('<blank>');
    // GGUF token types (llama.cpp's): a SentencePiece user-defined piece is a normal token, a language tag a control one.
    const types = tokenizer.pieces.map((p) => (p.type === PIECE.UNKNOWN ? 2 : p.type === PIECE.CONTROL ? 3
      : p.type === PIECE.UNUSED ? 5 : p.type === PIECE.BYTE ? 6 : /^<[a-z]{2,3}-[A-Za-z]{2,4}>$/.test(p.piece) ? 3 : 1)).concat(3); // <blank>: control
    const scores = tokenizer.pieces.map((p) => p.score).concat(Buffer.alloc(4));
    const winLength = Math.round(Number(cfg('preprocessor.window_size')) * sampleRate);
    const hopLength = Math.round(Number(cfg('preprocessor.window_stride')) * sampleRate);
    const kvs: Kv[] = [
      ['general.architecture', 'str', 'parakeet'],
      ['general.name', 'str', spec.name],
      ['general.basename', 'str', 'parakeet-tdt'],
      ['general.version', 'str', spec.version],
      ['general.size_label', 'str', spec.sizeLabel],
      ['general.author', 'str', spec.author],
      ['general.organization', 'str', spec.organization],
      ['general.license', 'str', spec.license],
      ['general.license.name', 'str', spec.licenseName],
      ['general.license.link', 'str', spec.licenseLink],
      ['general.repo_url', 'str', `https://huggingface.co/${spec.repo}`],
      ['general.languages', 'str[]', spec.languages],
      ['stt.variant', 'str', spec.variant],
      ['stt.capability.translate', 'bool', false],
      ['stt.capability.lang_detect', 'bool', true],
      ['stt.capability.streaming', 'bool', false],
      ['stt.parakeet.head_kind', 'str', 'tdt'],
      ['tokenizer.ggml.model', 'str', 'bpe'],
      ...(tokenizer.unk >= 0 ? [['tokenizer.ggml.unknown_token_id', 'u32', tokenizer.unk] as Kv] : []),
      ...(tokenizer.bos >= 0 ? [['tokenizer.ggml.bos_token_id', 'u32', tokenizer.bos] as Kv] : []),
      ...(tokenizer.eos >= 0 ? [['tokenizer.ggml.eos_token_id', 'u32', tokenizer.eos] as Kv] : []),
      ['tokenizer.ggml.blank_token_id', 'u32', vocab],
      ['stt.parakeet.encoder.n_layers', 'u32', nLayers],
      ['stt.parakeet.encoder.d_model', 'u32', dModel],
      ['stt.parakeet.encoder.n_heads', 'u32', int('encoder.n_heads')],
      ['stt.parakeet.encoder.d_ff', 'u32', dModel * int('encoder.ff_expansion_factor')],
      ['stt.parakeet.encoder.conv_kernel', 'u32', kernel],
      ['stt.parakeet.encoder.subsampling_factor', 'u32', int('encoder.subsampling_factor')],
      ['stt.parakeet.encoder.subsampling_channels', 'u32', int('encoder.subsampling_conv_channels')],
      ['stt.parakeet.encoder.pos_emb_max_len', 'u32', int('encoder.pos_emb_max_len')],
      ['stt.parakeet.encoder.use_bias', 'bool', false],
      ['stt.parakeet.encoder.xscaling', 'bool', (yamlValue(config, 'encoder.xscaling') ?? 'true') === 'true'],
      ['stt.parakeet.encoder.att_context_left', 'i32', -1],
      ['stt.parakeet.encoder.att_context_right', 'i32', -1],
      ['stt.parakeet.encoder.att_context_style', 'str', 'regular'],
      ['stt.parakeet.encoder.conv_context_left', 'i32', (kernel - 1) >> 1],
      ['stt.parakeet.encoder.conv_context_right', 'i32', (kernel - 1) >> 1],
      ['stt.parakeet.encoder.conv_norm_type', 'str', 'batch_norm'],
      ['stt.parakeet.predictor.hidden', 'u32', predHidden],
      ['stt.parakeet.predictor.n_layers', 'u32', predLayers],
      ['stt.parakeet.predictor.vocab', 'u32', vocab + 1],
      ['stt.parakeet.joint.hidden', 'u32', jointHidden],
      ['stt.parakeet.joint.num_extra_outputs', 'u32', extra],
      ['stt.parakeet.joint.activation', 'str', cfg('joint.jointnet.activation').toLowerCase()],
      ['stt.parakeet.tdt.durations', 'i32[]', durations],
      ['stt.parakeet.tdt.max_symbols', 'u32', maxSymbols],
      ['stt.frontend.type', 'str', 'mel'],
      ['stt.frontend.num_mels', 'u32', int('preprocessor.features')],
      ['stt.frontend.sample_rate', 'u32', sampleRate],
      ['stt.frontend.n_fft', 'u32', int('preprocessor.n_fft')],
      ['stt.frontend.win_length', 'u32', winLength],
      ['stt.frontend.hop_length', 'u32', hopLength],
      ['stt.frontend.window', 'str', cfg('preprocessor.window')],
      ['stt.frontend.normalize', 'str', 'per_feature'],
      ['stt.frontend.dither', 'f32', Number(cfg('preprocessor.dither'))],
      ['stt.frontend.pre_emphasis', 'f32', 0.97],
      ['stt.frontend.f_min', 'f32', 0],
      ['stt.frontend.f_max', 'f32', sampleRate / 2],
      ['stt.capability.speaker_diarization', 'bool', false],
      ['general.file_type', 'u32', LLAMA_FTYPE_MOSTLY_Q8_0],
      ['tokenizer.ggml.tokens', 'str[]', tokens],
      ['tokenizer.ggml.scores', 'f32[]', scores],
      ['tokenizer.ggml.token_type', 'i32[]', types],
    ];

    // Header: magic, version 3, counts, metadata, tensor infos; then the data, each tensor aligned to 32 bytes.
    const infos: Buffer[] = [];
    let dataOffset = 0;
    const offsets: number[] = [];
    for (const p of plan) {
      const name = Buffer.from(p.name, 'utf8');
      const info = Buffer.alloc(8 + name.length + 4 + 8 * p.ne.length + 4 + 8);
      let o = info.writeBigUInt64LE(BigInt(name.length));
      o += name.copy(info, o);
      o = info.writeUInt32LE(p.ne.length, o);
      for (const d of p.ne) o = info.writeBigUInt64LE(BigInt(d), o);
      o = info.writeUInt32LE(GGML_TYPE[p.type], o);
      info.writeBigUInt64LE(BigInt(dataOffset), o);
      infos.push(info);
      offsets.push(dataOffset);
      dataOffset = align(dataOffset + bytesOf(p));
    }
    const head = Buffer.alloc(24);
    head.write('GGUF', 0, 'latin1');
    head.writeUInt32LE(3, 4);
    head.writeBigUInt64LE(BigInt(plan.length), 8);
    head.writeBigUInt64LE(BigInt(kvs.length), 16);
    let header = Buffer.concat([head, encodeKvs(kvs), ...infos]);
    header = Buffer.concat([header, Buffer.alloc(align(header.length) - header.length)]);

    const dst = await fs.promises.open(out, 'w');
    try {
      await dst.write(header, 0, header.length, 0);
      const readTensor = async (name: string) => {
        const t = tensors.get(name) as TensorRef;
        const storage = zip.get(`${prefix}data/${t.key}`);
        if (!storage) throw new Error(`model_weights.ckpt has no storage for ${name}`);
        const n = t.shape.reduce((a, b) => a * b, 1);
        const raw = await readAt(src, storage.offset + t.offset * 4, n * 4);
        return new Float32Array(raw.buffer, raw.byteOffset, n);
      };
      const total = plan.reduce((n, p) => n + bytesOf(p), 0);
      let done = 0;
      for (const [i, p] of plan.entries()) {
        let x = await readTensor(p.sources[0]);
        if (p.sources.length > 1) {
          const y = await readTensor(p.sources[1]);
          x = x.map((v, j) => Math.fround(v + y[j]));
        }
        const data = p.type === 'Q8_0' ? quantizeQ8_0(x) : p.type === 'F16' ? toHalves(x) : Buffer.from(x.buffer, x.byteOffset, x.byteLength);
        await dst.write(data, 0, data.length, header.length + offsets[i]);
        done += data.length;
        onProgress(done / total);
      }
      const end = header.length + dataOffset; // the last tensor's padding, too
      await dst.truncate(end);
    } finally {
      await dst.close();
    }
  } finally {
    await src.close();
  }
}
