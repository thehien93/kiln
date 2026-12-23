// Which file system errors a hostile tree can cause (modes, link loops, names too long, a path that stopped being a
// directory). Any other error code is the machine failing (EIO, EMFILE, ENOSPC, EROFS, ENOMEM ...), and the run must
// not be graded on it: the integrity helper exits 4 and the engine reports an infrastructure error (L7).
const HEAD_FAULT = new Set(["EACCES", "EPERM", "ENAMETOOLONG", "ELOOP", "ENOTDIR", "ENOENT", "EISDIR"]);

export function isHeadFault(code) {
  return typeof code === "string" && HEAD_FAULT.has(code);
}
