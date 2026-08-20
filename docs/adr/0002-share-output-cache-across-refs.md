---
status: accepted
---

# Share output caches across repository refs

Output cache entries are scoped to a repository rather than a branch or tag, allowing different refs to reuse an output when its explicit key and stable execution fingerprint match. This improves reuse for identical file content across branches, while making pipeline authors responsible for including every content-affecting source file or value in the output key; the execution fingerprint automatically covers runner name, command, cwd, environment variable names, and output path without including rotating environment values.
