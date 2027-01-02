#!/usr/bin/env python3
"""stash_reach.py [hours] [--json FILE] [--compare FILE]

Who hands over the fixes of people who keep their location OFF the stash, and what it would cost
to lose the stash as a source. Written for the change that stopped phones registering their
friends' namespaces: run it before and after, and compare.

An author is opted out when their newest `trail.push` says `stash.use` is `read` or `off`. Builds
that predate that attribute are inferred. A `stash.batch` that published anything means the stash
carries the author. Failing that, its ticket is in the push list only when it does, so
`sync.peers_requested` above the author's friend count means `carry` and a count equal to it means
not. (The push list alone is not enough: a batch that worked leaves the stash out of it.) An author
with none of these is `unknown`.

For each author -> reader pair, from `fix.provenance` (one span per fix that arrived):
  sources  who delivered it
  gap      minutes between arrivals, p50 / p90, for pairs with at least MIN_ARRIVALS
  no-stash the same pairs with stash arrivals removed. This is the WORST case, not a forecast: a
           fix the stash delivered first may also have been on its way from a repeater, and is not
           counted. Pairs left with too few arrivals to measure are counted as `starved`.

Tempo keeps 7 days. The reader's phone must have been running to receive anything, so read gaps
as a comparison between two runs, never as an absolute delay.
"""
import argparse, collections, json, statistics, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
MIN_ARRIVALS = 10
CHUNK_H = 6
LIMIT = 5000
SOURCES = ("stash", "repeater", "author", "friend", "other")


def search(query, start, end):
    # tq.sh only looks back from now, so windows go through lib.sh directly.
    script = '. "$0/lib.sh"; grafana_curl /api/datasources/proxy/uid/tempo/api/search -G ' \
             '--data-urlencode "q=$1" --data-urlencode "start=$2" --data-urlencode "end=$3" ' \
             '--data-urlencode "limit=$4" --data-urlencode "spss=100"'
    # lib.sh is found relative to $0, which is the directory here.
    out = subprocess.run(["sh", "-c", script, str(HERE), query, str(start), str(end), str(LIMIT)],
                         capture_output=True, text=True)
    try:
        traces = json.loads(out.stdout).get("traces") or []
    except ValueError:
        sys.exit(f"stash_reach: Tempo refused a query: {(out.stdout or out.stderr)[:300]}")
    if len(traces) >= LIMIT:
        print(f"warning: a {CHUNK_H} h window hit the {LIMIT} trace limit; counts are low",
              file=sys.stderr)
    for trace in traces:
        for group in trace.get("spanSets") or []:
            for span in group.get("spans") or []:
                attrs = {a["key"]: next(iter(a["value"].values()), None)
                         for a in span.get("attributes") or []}
                yield span["spanID"], int(span["startTimeUnixNano"]) / 1e9, attrs


def sweep(pool, query, hours, now):
    edges = [(now - h * 3600, now - max(h - CHUNK_H, 0) * 3600)
             for h in range(hours, 0, -CHUNK_H)]
    seen = {}
    for rows in pool.map(lambda e: list(search(query, *e)), edges):
        for span_id, at, attrs in rows:
            seen[span_id] = (at, attrs)
    return sorted(seen.values(), key=lambda row: row[0])


def quantiles(times):
    gaps = sorted((b - a) / 60 for a, b in zip(times, times[1:]))
    return (statistics.median(gaps), gaps[int(0.9 * (len(gaps) - 1))]) if gaps else None


def pair_gaps(pairs):
    """Median over pairs of each pair's p50/p90, with and without the stash, on the SAME pairs."""
    kept, starved = [], 0
    for arrivals in pairs:
        if len(arrivals) < MIN_ARRIVALS:
            continue
        without = [at for at, source in arrivals if source != "stash"]
        if len(without) < MIN_ARRIVALS:
            starved += 1
            continue
        kept.append((*quantiles([at for at, _ in arrivals]), *quantiles(without)))
    mid = [round(statistics.median(col), 1) for col in zip(*kept)] or [None] * 4
    return {"pairs": len(kept), "starved": starved, "all": mid[:2], "no_stash": mid[2:]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("hours", nargs="?", type=int, default=72)
    ap.add_argument("--json")
    ap.add_argument("--compare")
    args = ap.parse_args()
    now = int(time.time())
    me = "resource.service.instance.id"
    with ThreadPoolExecutor(6) as pool:
        fixes = sweep(pool, f'{{ name = "fix.provenance" }} | select(span.sc.author, '
                            f'span.fix.source, {me})', args.hours, now)
        pushes = sweep(pool, f'{{ name = "trail.push" }} | select(span.stash.use, '
                             f'span.sync.peers_requested, {me})', args.hours, now)
        # Rust's unsigned counts reach Tempo as strings, so `> 0` would match nothing.
        batches = sweep(pool, f'{{ name = "stash.batch" && span.batch.publish != "0" && '
                              f'span.batch.publish != nil }} | select({me})', args.hours, now)
        health = sweep(pool, f'{{ name = "device.health" }} | select(span.sharing.friends, {me})',
                       168, now)

    friends = {a.get("service.instance.id"): int(a["sharing.friends"])
               for _, a in health if a.get("sharing.friends") is not None}
    batched = {a.get("service.instance.id") for _, a in batches}
    use = {}
    for _, a in pushes:
        phone, stated = a.get("service.instance.id"), a.get("stash.use")
        if stated in ("carry", "read", "off"):
            use[phone] = stated
        elif phone in batched:
            use[phone] = "carry"
        elif phone in friends and a.get("sync.peers_requested") is not None:
            use[phone] = "carry" if int(a["sync.peers_requested"]) > friends[phone] else "read/off?"

    by_author = collections.defaultdict(collections.Counter)
    pairs = collections.defaultdict(list)
    for at, a in fixes:
        author, reader = a.get("sc.author"), a.get("service.instance.id")
        by_author[author][a.get("fix.source")] += 1
        pairs[author, reader].append((at, a.get("fix.source")))

    result = {"hours": args.hours, "at": now, "groups": {}}
    group_of = lambda author: {"carry": "carried", None: "unknown"}.get(use.get(author), "opted out")
    for group in ("opted out", "carried", "unknown"):
        authors = [a for a in by_author if group_of(a) == group]
        rows = [v for (author, _), v in pairs.items() if author in authors]
        total = sum((by_author[a] for a in authors), collections.Counter())
        result["groups"][group] = {
            "authors": len(authors), "arrivals": sum(total.values()),
            "sources": {s: total[s] for s in SOURCES},
            "gap": pair_gaps(rows),
            "pairs_only_stash": sum(1 for r in rows if r and all(s == "stash" for _, s in r)),
            "pairs_total": len(rows),
        }

    before = json.loads(Path(args.compare).read_text()) if args.compare else None
    for label, run in (("before", before), ("now", result)):
        if run is None:
            continue
        print(f"== {label}: {run['hours']} h to "
              f"{time.strftime('%Y-%m-%d %H:%M', time.localtime(run['at']))}")
        for group, g in run["groups"].items():
            n = max(g["arrivals"], 1)
            share = "  ".join(f"{s} {g['sources'][s]} ({100 * g['sources'][s] // n}%)"
                              for s in SOURCES if g["sources"][s])
            print(f"{group}: {g['authors']} authors, {g['arrivals']} fixes arrived"
                  f" ({g['arrivals'] * 24 / run['hours']:.0f}/day)\n   {share}")
            gap = g["gap"]
            if gap["pairs"]:
                print(f"   gap: p50 {gap['all'][0]} min, p90 {gap['all'][1]} min; without the stash "
                      f"(worst case) p50 {gap['no_stash'][0]}, p90 {gap['no_stash'][1]}"
                      f" ({gap['pairs']} pairs, {gap['starved']} more starved)")
            print(f"   pairs served by the stash alone: {g['pairs_only_stash']} of {g['pairs_total']}")
    print("\nauthors:")
    for author, counts in sorted(by_author.items(), key=lambda kv: -sum(kv[1].values())):
        print(f"   {author}  {use.get(author, 'unknown'):<10}"
              + "  ".join(f"{s} {counts[s]}" for s in SOURCES if counts[s]))
    if args.json:
        Path(args.json).write_text(json.dumps(result, indent=1))


if __name__ == "__main__":
    main()
