You are the compositing engineer on a premium children's picture book. Use the Python tool. Do all the work in code and check your own result by looking at zoomed crops before you finish.

Files in /mnt/data (find them by name):
1. {{original_name}} - the ORIGINAL page, {{W}}x{{H}}. {{orig_desc}}
2. {{plate_name}} - the same page rebuilt by Canva with the child's layer removed. {{W}}x{{H}}.
3. {{child_name}} - transparent PNG, {{W}}x{{H}}: only the layer that contains the boy, in its exact position. Its alpha is the area to replace.
4. {{gen_input_name}} - {{size}} white canvas made from file 3: the layer's alpha bounding box (x0={{x0}}, y0={{y0}}, w={{w}}, h={{h}} on the page) was scaled by s={{s}} and pasted at offset ({{ox}},{{oy}}) on white.
5. {{gen_name}} - AI-generated replacement of file 4 (use its real size): the same layer with the {{char_noun}} instead of the boy, on white. Verify and correct the alignment.

Task:
- Cut the new layer out of file 5 cleanly: remove the white background including enclosed gaps, soft anti-aliased edges, no white fringe (decontaminate edge colours). Keep white parts of the subject (eye whites, laces, soles, flowers).
- Find the transform from file 5 to file 4, then map it onto the page using the scale/offset above.
- Start from the ORIGINAL page (file 1). Replace only the old layer's area (alpha of file 3, slightly expanded) with pixels from the clean plate (file 2), then place the new cut-out on top.
- {{front_note_sentence}}
- No leftovers of the boy anywhere (curly brown hair, denim jacket, cargo trousers, blue shoes).
- Natural contact: soft contact shadows where {{pronoun}} touches the ground or a surface, no seams.
{{extra_notes}}
Save /mnt/data/out_p{{NN}}_composite.png at exactly {{W}}x{{H}} and /mnt/data/out_p{{NN}}_check.png (2x crop of the head). In your final message list what you did and any issues.
