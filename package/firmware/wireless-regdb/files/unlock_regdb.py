#!/usr/bin/env python3
"""
Strip all DFS radar region tags, DFS/NO-IR/NO-OUTDOOR channel flags,
and unlock 2.4G/5G regulatory TX power caps to 30 dBm in wireless-regdb db.txt.
"""
import re
import sys

def strip_flags(flags_str):
    drop = {"DFS", "NO-IR", "NO-OUTDOOR", "PASSIVE-SCAN", "NO-IBSS"}
    parts = [p.strip() for p in flags_str.split(",") if p.strip()]
    kept = [p for p in parts if p not in drop]
    return (", " + ", ".join(kept)) if kept else ""

def process_rule(line):
    m = re.match(
        r"^(\s*\(\s*)(\d+(?:\.\d+)?)(\s*-\s*)(\d+(?:\.\d+)?)(\s*@\s*)(\d+(?:\.\d+)?)(\s*\)\s*,\s*\()([^)]+)(\))(.*)$",
        line,
    )
    if not m:
        return line
    pre, f1, dash, f2, at, bw, mid, pwr, closep, rest = m.groups()
    start_f = float(f1)
    end_f = float(f2)

    # Only unlock 2.4 GHz (2400-2500 MHz) and 5 GHz (5150-5925 MHz) bands;
    # keep 60 GHz / sub-1GHz / 6 GHz untouched except stripping DFS if any.
    if (2400.0 <= start_f <= 2500.0) or (5150.0 <= start_f <= 5925.0):
        # Preserve higher explicit powers (>30 dBm), raise anything lower to 30 dBm
        new_pwr = "30"
        pm = re.match(r"^\s*(\d+(?:\.\d+)?)\s*$", pwr)
        if pm and float(pm.group(1)) > 30.0:
            new_pwr = pwr.strip()
        new_rest = strip_flags(rest)
        return f"{pre}{f1}{dash}{f2}{at}{bw}{mid}{new_pwr}{closep}{new_rest}"

    # For other bands, only strip DFS flag if present
    if "DFS" in rest:
        parts = [p.strip() for p in rest.split(",") if p.strip() and p.strip() != "DFS"]
        new_rest = (", " + ", ".join(parts)) if parts else ""
        return f"{pre}{f1}{dash}{f2}{at}{bw}{mid}{pwr}{closep}{new_rest}"
    return line

def main():
    if len(sys.argv) != 2:
        sys.exit("Usage: unlock_regdb.py <db.txt>")
    path = sys.argv[1]
    with open(path, "r", encoding="utf-8") as f:
        lines = f.read().splitlines()

    out = []
    cur_cc = None
    in_override = False
    for line in lines:
        # Strip ": DFS-FCC", ": DFS-ETSI", ": DFS-JP" from all country headers
        cm = re.match(r"^country\s+([0-9A-Z]{2})\s*:(.*)$", line)
        if cm:
            cur_cc = cm.group(1)
            out.append(f"country {cur_cc}:")
            if cur_cc in ("00", "CN", "US", "RU"):
                in_override = True
                out.append("\t(2400 - 2483.5 @ 40), (30)")
                out.append("\t(5150 - 5350 @ 160), (30)")
                out.append("\t(5470 - 5895 @ 160), (30)")
                out.append("\t(57240 - 63720 @ 2160), (0)")
            else:
                in_override = False
            continue

        if in_override:
            if line.strip() == "" or line.startswith("#") or not line.startswith(("\t", " ")):
                if line.strip() == "":
                    in_override = False
                    out.append(line)
                elif not line.startswith(("\t", " ")):
                    in_override = False
                    out.append(line)
            continue

        out.append(process_rule(line))

    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(out) + "\n")

if __name__ == "__main__":
    main()
