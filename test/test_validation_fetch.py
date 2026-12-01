# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import importlib.util
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('fetch_validation', Path(__file__).resolve().parents[1] / 'scripts/fetch-validation-prices.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class FetchValidationTest(unittest.TestCase):
    def response(self, splits=False, null=False):
        result = {'meta': {'symbol': 'TEST.AX', 'exchangeTimezoneName': 'Australia/Sydney'},
                  'timestamp': [1735776000], 'indicators': {'quote': [{'open': [None if null else 10], 'high': [11], 'low': [9], 'close': [10], 'volume': [100]}],
                  'adjclose': [{'adjclose': [9]}]}, 'events': {'dividends': {'x': {'date': 1735776000, 'amount': .1}}}}
        if splits:
            result['events']['splits'] = {'x': {'numerator': 2, 'denominator': 1}}
        return io.BytesIO(json.dumps({'chart': {'result': [result], 'error': None}}).encode())

    def test_raw_receipt_and_dividend_candidate_without_invented_pay_date(self):
        with tempfile.TemporaryDirectory() as d, patch.object(module.urllib.request, 'urlopen', return_value=self.response()):
            output=Path(d)/'quotes'
            module.fetch(output,['TEST.AX'],'2025-01-01','2025-01-03')
            self.assertTrue((output/'TEST.AX.json').exists())
            self.assertIn('TEST.AX,2025-01-02,1,0.1,', (output/'actions-needing-pay-dates.csv').read_text())
            manifest=json.loads((output/'inputs.json').read_text())
            self.assertNotIn('complete',manifest['prices'][0])
            with self.assertRaisesRegex(ValueError,'already exists'):
                module.fetch(output,['TEST.AX'],'2025-01-01','2025-01-03')

    def test_split_adjusted_history_is_not_mislabeled_as_raw(self):
        with tempfile.TemporaryDirectory() as d, patch.object(module.urllib.request, 'urlopen', return_value=self.response(splits=True)):
            output=Path(d)/'quotes'
            with self.assertRaisesRegex(ValueError,'split events'):
                module.fetch(output,['TEST.AX'],'2025-01-01','2025-01-03')
            self.assertFalse(output.exists())

    def test_null_quotes_are_reported_and_never_filled(self):
        with tempfile.TemporaryDirectory() as d, patch.object(module.urllib.request, 'urlopen', return_value=self.response(null=True)):
            output=Path(d)/'quotes'
            module.fetch(output,['TEST.AX'],'2025-01-01','2025-01-03')
            self.assertEqual(len(json.loads((output/'rejected.json').read_text())),1)
            self.assertEqual(len((output/'TEST.AX.csv').read_text().splitlines()),1)
