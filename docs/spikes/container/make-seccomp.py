#!/usr/bin/env python3
"""Builds a seccomp profile = Docker's default profile (pinned moby tag) + an unconditional allow for the
syscalls bubblewrap needs to build its own namespaces. Output path is argv[1]. Prints what the default did to them."""
import json, sys, urllib.request

TAG = "v28.0.0"
URL = f"https://raw.githubusercontent.com/moby/moby/{TAG}/profiles/seccomp/default.json"
NEEDED = ["unshare", "setns", "clone", "clone3", "mount", "umount2", "pivot_root"]

d = json.load(urllib.request.urlopen(URL, timeout=30))
print("source:", URL, "defaultAction:", d["defaultAction"], "rules:", len(d["syscalls"]))
for r in d["syscalls"]:
    hit = sorted(set(r["names"]) & set(NEEDED))
    if hit:
        print("  default rule:", hit, "includes=", r.get("includes"), "args=", r.get("args"), r["action"])
d["syscalls"].append({"names": NEEDED, "action": "SCMP_ACT_ALLOW"})
json.dump(d, open(sys.argv[1], "w"))
print("wrote", sys.argv[1], "(adds unconditional ALLOW for", ", ".join(NEEDED) + ")")
