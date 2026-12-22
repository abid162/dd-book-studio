#!/usr/bin/env python3
"""Replace BiRefNet's exported deformable convolutions (expanded into huge gather graphs) with
the ONNX DeformConv op (opset 19), which ONNX Runtime runs on CPU with far less memory."""
import sys, onnx, numpy as np
from onnx import helper, numpy_helper
src, dst = sys.argv[1:3]
m = onnx.load(src)
g = m.graph
print("opset", [(o.domain, o.version) for o in m.opset_import])
inits = {i.name: i for i in g.initializer}
consts = {n.output[0]: n for n in g.node if n.op_type == "Constant"}
prefixes = sorted({n.name.split("atrous_conv/")[0] + "atrous_conv/" for n in g.node if "atrous_conv/" in n.name})
keep_suffix = {"offset_conv/Conv", "modulator_conv/Conv", "Sigmoid", "Mul", "Constant"}
remove, add = set(), []
for P in prefixes:
    nodes = {n.name[len(P):]: n for n in g.node if n.name.startswith(P)}
    off = nodes["offset_conv/Conv"]; X = off.input[0]; O = off.output[0]
    M = nodes["Mul"].output[0]
    regs = [n for k, n in nodes.items() if k == "Conv"]
    assert len(regs) == 1, P
    Wn = regs[0].input[1]; W = numpy_helper.to_array(inits[Wn]); k = W.shape[2]
    add3 = nodes["Add_3"]; Y = add3.output[0]
    bname = [i for i in add3.input if i != regs[0].output[0]][0]
    b = numpy_helper.to_array(consts[bname].attribute[0].t).reshape(-1)
    bias_init = numpy_helper.from_array(b.astype(np.float32), P + "deform_bias")
    g.initializer.append(bias_init)
    pad = k // 2
    add.append(helper.make_node("DeformConv", [X, Wn, O, bias_init.name, M], [Y], name=P + "DeformConv",
                                kernel_shape=[k, k], pads=[pad, pad, pad, pad], strides=[1, 1], dilations=[1, 1], group=1, offset_group=1))
    for kname, n in nodes.items():
        if kname not in keep_suffix: remove.add(n.name)
print(len(prefixes), "deformable convs replaced")
newnodes = []
inserted = False
order = {}
for n in g.node:
    if n.name in remove: continue
    newnodes.append(n)
# insert each DeformConv right after the node producing its mask
by_out = {}
for d in add: by_out[d.input[4]] = d
final = []
for n in newnodes:
    final.append(n)
    for o in n.output:
        if o in by_out: final.append(by_out.pop(o))
assert not by_out
del g.node[:]; g.node.extend(final)
# drop now-unused constants / initializers
used = {i for n in g.node for i in n.input} | {o.name for o in g.output}
keep = [n for n in g.node if not (n.op_type == "Constant" and n.output[0] not in used)]
del g.node[:]; g.node.extend(keep)
used = {i for n in g.node for i in n.input}
inits2 = [i for i in g.initializer if i.name in used]
del g.initializer[:]; g.initializer.extend(inits2)
del g.value_info[:]
for o in m.opset_import:
    if o.domain in ("", "ai.onnx") and o.version < 19: o.version = 19
onnx.checker.check_model(m, full_check=False)
onnx.save(m, dst)
print("saved", dst)
