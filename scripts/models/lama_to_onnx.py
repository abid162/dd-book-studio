"""Export LaMa (big-lama TorchScript, github.com/Sanster/models release add_big_lama) to ONNX with a
dynamic image size. ONNX has no rfftn/irfftn, so the Fourier units are written with the ONNX DFT
op (opset 17): complex numbers are a trailing dimension of 2. Needs torch<=2.9 (newer torch has no
TorchScript loading). Checks the ONNX model against TorchScript on three sizes.
Usage: python lama_to_onnx.py big-lama.pt big-lama.onnx"""
import sys
import torch, numpy as np
SRC, DST = sys.argv[1:3]
from torch.onnx import register_custom_op_symbolic
from torch.onnx import symbolic_helper as sh
OP = 17
def i64(g, v): return g.op("Constant", value_t=torch.tensor(v, dtype=torch.int64))
def f32(g, v): return g.op("Constant", value_t=torch.tensor(v, dtype=torch.float32))
def dimsize(g, x, d):
    return g.op("Gather", g.op("Shape", x), i64(g, d), axis_i=0)
def rfftn(g, x, s, dim, norm):
    x5 = g.op("Unsqueeze", x, i64(g, [-1]))
    y = g.op("DFT", x5, axis_i=3, onesided_i=1)
    y = g.op("DFT", y, axis_i=2)
    hw = g.op("Cast", g.op("Mul", dimsize(g, x, 2), dimsize(g, x, 3)), to_i=1)
    return g.op("Mul", y, g.op("Reciprocal", g.op("Sqrt", hw)))
def real(g, z): return g.op("Gather", z, i64(g, 0), axis_i=-1)
def imag(g, z): return g.op("Gather", z, i64(g, 1), axis_i=-1)
def cplx(g, re, im):
    return g.op("Concat", g.op("Unsqueeze", re, i64(g, [-1])), g.op("Unsqueeze", im, i64(g, [-1])), axis_i=-1)
def irfftn(g, z, s, dim, norm):
    # z: [B,C,H,Wf,2]; s = [H, W]
    sl = sh._unpack_list(s) if sh._is_packed_list(s) else None
    if sl is not None:
        H, W = sl
        H = g.op("Reshape", H, i64(g, [1])); W = g.op("Reshape", W, i64(g, [1]))
    else:
        H = g.op("Reshape", g.op("Gather", s, i64(g, 0), axis_i=0), i64(g, [1]))
        W = g.op("Reshape", g.op("Gather", s, i64(g, 1), axis_i=0), i64(g, [1]))
    z = g.op("DFT", z, axis_i=2, inverse_i=1)
    Wf = g.op("Reshape", dimsize(g, z, 3), i64(g, [1]))
    tail = g.op("Slice", z, g.op("Sub", W, Wf), i64(g, [0]), i64(g, [3]), i64(g, [-1]))
    tail = g.op("Mul", tail, f32(g, [1.0, -1.0]))
    full = g.op("Concat", z, tail, axis_i=3)
    y = g.op("DFT", full, axis_i=3, inverse_i=1)
    y = g.op("Gather", y, i64(g, 0), axis_i=-1)
    hw = g.op("Cast", g.op("Mul", H, W), to_i=1)
    return g.op("Mul", y, g.op("Sqrt", hw))
for n, f in [("fft_rfftn", rfftn), ("real", real), ("imag", imag), ("complex", cplx), ("fft_irfftn", irfftn)]:
    register_custom_op_symbolic("aten::" + n, f, OP)
net = torch.jit.load(SRC, map_location="cpu").eval()
x = torch.rand(1,3,256,384); m = (torch.rand(1,1,256,384)>0.7).float()
torch.onnx.export(net, (x, m), DST, input_names=["image","mask"], output_names=["output"],
  dynamic_axes={"image":{2:"h",3:"w"},"mask":{2:"h",3:"w"},"output":{2:"h",3:"w"}}, opset_version=OP, dynamo=False)
import onnxruntime as ort
s = ort.InferenceSession(DST, providers=["CPUExecutionProvider"])
worst = 0.0
for hh, ww in [(256,384),(512,512),(392,784)]:
    x = torch.rand(1,3,hh,ww); m = (torch.rand(1,1,hh,ww)>0.7).float()
    with torch.no_grad(): ref = net(x, m).numpy()
    out = s.run(None, {"image": x.numpy(), "mask": m.numpy()})[0]
    d = float(np.abs(ref-out).max()); worst = max(worst, d)
    print(hh, ww, "max abs diff", d)
assert worst < 1e-3, "ONNX output differs from TorchScript"
print("ok", DST)
