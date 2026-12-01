#!/usr/bin/env python3
# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
"""Stage Yahoo daily quotes and action candidates; never certify completeness.

Split-bearing histories require a vendor export of actual historical raw prices.
Dividend payment dates are deliberately blank: Yahoo ex-dates are not pay dates.
"""
import argparse
import csv
import hashlib
import json
import re
import tempfile
import urllib.parse
import urllib.request
from datetime import date, datetime, time, timezone
from pathlib import Path
from zoneinfo import ZoneInfo


def fetch(output: Path, symbols: list[str], start: str, end: str) -> None:
    if output.exists():
        raise ValueError(f"Output already exists: {output}")
    first, last = date.fromisoformat(start), date.fromisoformat(end)
    if first >= last:
        raise ValueError("start must precede the exclusive end date")
    if not symbols or any(not re.fullmatch(r"[A-Z0-9][A-Z0-9.^_-]*", s) for s in symbols):
        raise ValueError("Explicit valid symbols required")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.fetch-', dir=output.parent) as temporary:
        stage = Path(temporary)
        manifest = {"schema": "validation-inputs.v1", "prices": []}
        receipts = []
        actions = []
        rejected = []
        for symbol in dict.fromkeys(symbols):
            # Fetch through retrieval date to detect later splits, which can change
            # historical Yahoo prices even when a shorter end date was requested.
            params = urllib.parse.urlencode({"period1": int(datetime.combine(first, time(), timezone.utc).timestamp()),
                "period2": int(datetime.now(timezone.utc).timestamp()), "interval": "1d", "events": "div,splits,capitalGains"})
            url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(symbol)}?{params}"
            request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(request, timeout=30) as response:
                raw = response.read()
            retrieved = datetime.now(timezone.utc).isoformat()
            (stage / f'{symbol}.json').write_bytes(raw)
            chart = json.loads(raw)['chart']
            if chart.get('error') or not chart.get('result'):
                raise ValueError(f"{symbol}: provider error {chart.get('error')}")
            result = chart['result'][0]
            if result['meta']['symbol'] != symbol:
                raise ValueError(f"{symbol}: response symbol differs")
            events = result.get('events', {})
            if events.get('splits'):
                raise ValueError(f"{symbol}: split events present; supply actual historical raw-price CSV instead")
            if events.get('capitalGains'):
                raise ValueError(f"{symbol}: capital-gain distributions require a complete action export")
            tz = ZoneInfo(result['meta']['exchangeTimezoneName'])
            local_date = lambda ts: datetime.fromtimestamp(ts, tz).date().isoformat()
            quotes = result['indicators']['quote'][0]
            adjusted = result['indicators']['adjclose'][0]['adjclose']
            with (stage / f'{symbol}.csv').open('w', newline='') as f:
                writer = csv.writer(f)
                writer.writerow(['symbol','date','open','high','low','close','volume','totalReturn'])
                count = 0
                for i, timestamp in enumerate(result['timestamp']):
                    day = local_date(timestamp)
                    if not start <= day < end:
                        continue
                    values = [quotes[k][i] for k in ['open','high','low','close','volume']] + [adjusted[i]]
                    if any(v is None for v in values):
                        rejected.append({'symbol':symbol,'date':day,'reason':'Null quote field','values':values})
                        continue
                    writer.writerow([symbol, day, *values]); count += 1
            for event in events.get('dividends', {}).values():
                day = local_date(event['date'])
                if start <= day < end:
                    actions.append([symbol,day,1,event['amount'],''])
            manifest['prices'].append({'file':f'{symbol}.csv','source':url,'retrievedAt':retrieved})
            receipts.append({'symbol':symbol,'rows':count,'url':url,'retrievedAt':retrieved,
                'rawSha256':hashlib.sha256(raw).hexdigest(),'splitEvents':0})
        with (stage / 'actions-needing-pay-dates.csv').open('w', newline='') as f:
            writer=csv.writer(f);writer.writerow(['symbol','date','split','distribution','distributionPayDate']);writer.writerows(sorted(actions))
        (stage / 'inputs.json').write_text(json.dumps(manifest,indent=2)+'\n')
        (stage / 'receipts.json').write_text(json.dumps(receipts,indent=2)+'\n')
        (stage / 'rejected.json').write_text(json.dumps(rejected,indent=2)+'\n')
        (stage / 'README.txt').write_text('Provisional Yahoo quotes. Raw responses and conversion receipts are retained. No completeness claims. Dividend candidates need verified payment dates before import. Null quotes are listed in rejected.json; do not forward-fill them. Independent calendar, action and membership evidence are still required.\n')
        # Reserve first: do not replace another preparation's directory.
        output.mkdir()
        for p in stage.iterdir():
            p.rename(output / p.name)
    print(json.dumps({'output':str(output),'symbols':receipts,'rejected':len(rejected)},indent=2))


if __name__ == '__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output',type=Path)
    parser.add_argument('--symbols',required=True,help='Comma-separated symbols')
    parser.add_argument('--start',required=True)
    parser.add_argument('--end',required=True,help='Exclusive ISO end date')
    args=parser.parse_args()
    fetch(args.output, args.symbols.split(','), args.start, args.end)
