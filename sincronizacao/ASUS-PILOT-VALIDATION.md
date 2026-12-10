# First production validation of the ASUS pilot

Read-only except step 1. A real new release is not needed. Replace `R` with the run id from step 1.

1. Start one run (the only write): `gh workflow run kore-asus-pilot.yml` then `gh run list --workflow kore-asus-pilot.yml --limit 1`
2. Run result and per-board ASUS outcomes (a 451 shows here): `gh run view R --log | grep -E "published|unchanged|451|Error"`
3. Bot commit, or none if nothing changed: `gh api repos/rosesware/device-index/commits?per_page=3 --jq '.[]|[.sha[0:7],.commit.author.name,.commit.message]|@tsv'`
4. Pages deployment for that commit (record the check run id and time): `gh api repos/rosesware/device-index/commits/SHA/check-runs --jq '.check_runs[]|[.id,.name,.conclusion,.completed_at]|@tsv'`
   PASS: a `Cloudflare Pages` check run exists on the bot commit. FAIL: none after 10 minutes, see the fallback below.
5. Fetch both public files and compare with the manifest:
   `curl -s https://device-index.pages.dev/manifest.json -o m.json && curl -s https://device-index.pages.dev/asus-releases.json -o i.json`
   `python -c "import json,hashlib;m=json.load(open('m.json'))['releases'];b=open('i.json','rb').read();print(m['bytes']==len(b),m['sha256']==hashlib.sha256(b).hexdigest())"` expect `True True`
6. Cache headers and revalidation (expect `max-age=0, must-revalidate` and an ETag; the second request answers 304):
   `curl -sI https://device-index.pages.dev/manifest.json` then `curl -sI -H 'If-None-Match: ETAG' https://device-index.pages.dev/manifest.json`
7. Per-board result: `python -c "import json;[print(k,e['state'],e['version'],e['verifiedAt']) for k,e in json.load(open('i.json'))['entries'].items()]"` expect four boards, or fewer only where ASUS answered 451 and no earlier success exists.
8. kore observes the generation without D1: run kore with the network log on, then check that only `firmware-db.json`, `status.json`, `manifest.json` (conditional) and, once per new generation, `asus-releases.json` were requested, and none under `/api/`. The first 12 characters of the sha256 from step 5 must equal the generation kore reports.
9. One-alert behaviour uses the synthetic fixtures: `npm --prefix kore test`, tests `asus-release` and `feed-poll`.

Fallback if step 4 fails: the bot push did not start a Pages build. The smallest change is a `wrangler pages deploy firmware-db` step (or a Pages deploy hook call) at the end of the pilot job, using a Pages-scoped token stored as a repository secret. Do not add it before step 4 fails.
