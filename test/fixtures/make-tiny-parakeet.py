# Makes test/fixtures/tiny-parakeet.nemo, the checkpoint UNIT-CONVERT-01/02/03 and UNIT-MODEL-08 convert: a Parakeet
# TDT checkpoint in TranscribePsy2 0.6B's layout (its own model_config.yaml, a SentencePiece tokenizer, a PyTorch state
# dict with BatchNorm counters, a preprocessor table and clean-mode weights) shrunk to 2 layers of 32, random weights.
# The tests do not run this; it is kept to show how the file was made (#113). Its reference GGUF, whose SHA-256 the
# tests hold, came from transcribe.cpp 0.4.1's scripts/convert-parakeet.py, given a profile for this fixture (variant
# tdt-tiny-test, vocab 64, the 25 languages of Parakeet v3, the names in test/unit.ts's TINY_SPEC, clean_mode.* left
# out), then `transcribe-quantize --quant Q8_0`.
# Usage: OMEGACONF_MAX_YAML_EXPANDED_NODES=100000 python make-tiny-parakeet.py <TranscribePsy2's model_config.yaml> <out.nemo>
# (with torch, omegaconf and sentencepiece installed)
import sys, tarfile, tempfile
from pathlib import Path
import sentencepiece as spm
import torch
from omegaconf import OmegaConf

src_config, out = Path(sys.argv[1]), Path(sys.argv[2])
D, HEADS, FF, K, C, P, J, LAYERS, PRED_LAYERS, VOCAB, DURATIONS = 32, 2, 128, 9, 4, 32, 32, 2, 2, 64, [0, 1, 2, 3, 4]

work = Path(tempfile.mkdtemp())
text = work / 'text.txt'
text.write_text('\n'.join([
    'Bună ziua, mă numesc Ana și lucrez la o bibliotecă din Cluj.',
    'Astăzi plouă, așa că rămânem acasă și citim o carte.',
    'Trenul de la ora opt pleacă de pe linia a doua.',
    'Ședința începe mâine dimineață, după cafea.',
    'Copiii se joacă în parc până se întunecă.',
    'Țara are munți înalți, râuri lungi și câmpii întinse.',
] * 20), encoding='utf-8')
spm.SentencePieceTrainer.train(input=str(text), model_prefix=str(work / 'tok'), vocab_size=VOCAB, model_type='bpe',
                               character_coverage=1.0, user_defined_symbols=['<|nospeech|>', '<ro-RO>'],
                               bos_id=-1, eos_id=-1, num_threads=1, minloglevel=2,
                               normalization_rule_name='identity')  # no 240 KB normalization table
tokenizer = spm.SentencePieceProcessor(model_file=str(work / 'tok.model'))
pieces = [tokenizer.id_to_piece(i) for i in range(tokenizer.get_piece_size())]
assert len(pieces) == VOCAB

cfg = OmegaConf.load(src_config)
cfg.model_defaults.enc_hidden, cfg.model_defaults.pred_hidden, cfg.model_defaults.joint_hidden = D, P, J
cfg.encoder.n_layers, cfg.encoder.d_model, cfg.encoder.n_heads, cfg.encoder.subsampling_conv_channels = LAYERS, D, HEADS, C
cfg.decoder.prednet.pred_hidden, cfg.decoder.prednet.pred_rnn_layers, cfg.decoder.vocab_size = P, PRED_LAYERS, VOCAB
cfg.joint.jointnet.joint_hidden, cfg.joint.jointnet.encoder_hidden, cfg.joint.jointnet.pred_hidden = J, D, P
cfg.joint.num_classes, cfg.joint.vocabulary, cfg.labels = VOCAB, pieces, pieces
cfg.tokenizer.model_path = 'nemo:0000_tokenizer.model'
cfg.tokenizer.vocab_path = None
cfg.tokenizer.spe_tokenizer_vocab = None
OmegaConf.save(cfg, work / 'model_config.yaml')

g = torch.Generator().manual_seed(113)
rand = lambda *shape, scale=0.2: (torch.rand(*shape, generator=g) * 2 - 1) * scale
sd = {}
sd['preprocessor.featurizer.window'] = torch.hann_window(400)  # the preprocessor's tables: transcribe.cpp makes its own
sd['encoder.pre_encode.out.weight'] = rand(D, C * 16)
sd['encoder.pre_encode.out.bias'] = rand(D)
for i, shape in [(0, (C, 1, 3, 3)), (2, (C, 1, 3, 3)), (3, (C, C, 1, 1)), (5, (C, 1, 3, 3)), (6, (C, C, 1, 1))]:
    sd[f'encoder.pre_encode.conv.{i}.weight'] = rand(*shape)
    sd[f'encoder.pre_encode.conv.{i}.bias'] = rand(C)
for l in range(LAYERS):
    b = f'encoder.layers.{l}.'
    for norm in ['norm_feed_forward1', 'norm_conv', 'norm_self_att', 'norm_feed_forward2', 'norm_out']:
        sd[b + norm + '.weight'] = 1 + rand(D, scale=0.05)
        sd[b + norm + '.bias'] = rand(D, scale=0.05)
    for ff in ['feed_forward1', 'feed_forward2']:
        sd[b + ff + '.linear1.weight'] = rand(FF, D)
        sd[b + ff + '.linear2.weight'] = rand(D, FF)
    sd[b + 'conv.pointwise_conv1.weight'] = rand(2 * D, D, 1)
    sd[b + 'conv.depthwise_conv.weight'] = rand(D, 1, K)
    sd[b + 'conv.batch_norm.weight'] = 1 + rand(D, scale=0.05)
    sd[b + 'conv.batch_norm.bias'] = rand(D, scale=0.05)
    sd[b + 'conv.batch_norm.running_mean'] = rand(D, scale=0.05)
    sd[b + 'conv.batch_norm.running_var'] = 1 + rand(D, scale=0.05).abs()
    sd[b + 'conv.batch_norm.num_batches_tracked'] = torch.tensor(1000, dtype=torch.long)
    sd[b + 'conv.pointwise_conv2.weight'] = rand(D, D, 1)
    sd[b + 'self_attn.pos_bias_u'] = rand(HEADS, D // HEADS)
    sd[b + 'self_attn.pos_bias_v'] = rand(HEADS, D // HEADS)
    for lin in ['linear_q', 'linear_k', 'linear_v', 'linear_out', 'linear_pos']:
        sd[b + f'self_attn.{lin}.weight'] = rand(D, D)
sd['decoder.prediction.embed.weight'] = rand(VOCAB + 1, P)
for l in range(PRED_LAYERS):
    lstm = 'decoder.prediction.dec_rnn.lstm.'
    sd[lstm + f'weight_ih_l{l}'] = rand(4 * P, P)
    sd[lstm + f'weight_hh_l{l}'] = rand(4 * P, P)
    sd[lstm + f'bias_ih_l{l}'] = rand(4 * P)
    sd[lstm + f'bias_hh_l{l}'] = rand(4 * P)
sd['joint.pred.weight'], sd['joint.pred.bias'] = rand(J, P), rand(J)
sd['joint.enc.weight'], sd['joint.enc.bias'] = rand(J, D), rand(J)
sd['joint.joint_net.2.weight'], sd['joint.joint_net.2.bias'] = rand(VOCAB + 1 + len(DURATIONS), J), rand(VOCAB + 1 + len(DURATIONS))
for l in range(LAYERS):  # TranscribePsy2's optional clean mode: low-rank adapters the converter leaves out
    sd[f'clean_mode.layers.{l}.self_attn.linear_q.B'] = rand(D, 4)
    sd[f'clean_mode.layers.{l}.self_attn.linear_q.A'] = rand(4, D)
torch.save(sd, work / 'model_weights.ckpt')

with tarfile.open(out, 'w') as tar:  # NeMo's layout: an uncompressed tar of ./ entries
    for name, path in [('0000_tokenizer.model', work / 'tok.model'), ('model_config.yaml', work / 'model_config.yaml'),
                       ('model_weights.ckpt', work / 'model_weights.ckpt')]:
        info = tar.gettarinfo(str(path), arcname=f'./{name}')
        info.mtime, info.uid, info.gid, info.uname, info.gname = 0, 0, 0, '', ''
        with open(path, 'rb') as f:
            tar.addfile(info, f)
print(out, out.stat().st_size, 'bytes')
