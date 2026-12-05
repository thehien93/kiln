#!/usr/bin/env python3
"""Builds a seccomp profile = Docker's default profile (pinned moby tag and sha256) + an unconditional allow for the
syscalls bubblewrap needs to build its own namespaces. Output path is argv[1]. Prints what the default did to them."""
import hashlib, json, sys, urllib.request

TAG = "v28.0.0"
URL = f"https://raw.githubusercontent.com/moby/moby/{TAG}/profiles/seccomp/default.json"
SHA256 = "9c1025c88ccaa517b648da571961838744ea2137f176bfe6a48b21294cae9c76"  # of the file at TAG
NEEDED = ["unshare", "setns", "clone", "clone3", "mount", "umount2", "pivot_root"]

raw = urllib.request.urlopen(URL, timeout=30).read()
if hashlib.sha256(raw).hexdigest() != SHA256:
    sys.exit("refusing: downloaded default.json does not match the pinned sha256")
d = json.loads(raw)
print("source:", URL, "defaultAction:", d["defaultAction"], "rules:", len(d["syscalls"]))
for r in d["syscalls"]:
    hit = sorted(set(r["names"]) & set(NEEDED))
    if hit:
        print("  default rule:", hit, "includes=", r.get("includes"), "args=", r.get("args"), r["action"])
d["syscalls"].append({"names": NEEDED, "action": "SCMP_ACT_ALLOW"})
json.dump(d, open(sys.argv[1], "w"))
print("wrote", sys.argv[1], "(adds unconditional ALLOW for", ", ".join(NEEDED) + ")")
