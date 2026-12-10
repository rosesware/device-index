import datetime as dt
import unittest
import sync

NOW=dt.datetime(2026,12,11,4,30,tzinfo=dt.timezone.utc)
ROWS={'a':'{"v":1}','b':'{"v":2}'}

def generation(rows):
    probe=sync.Publisher(None,False)
    probe.observe('x',rows,NOW)
    return probe.active['x'][0]

def publisher(known=None):
    p=sync.Publisher(None,False)
    if known:
        p.active['src']=known
    return p

class Observe(unittest.TestCase):
    def test_equal_hash_skips_all_writes(self):
        p=publisher((generation(ROWS),(NOW-dt.timedelta(days=1)).isoformat()))
        self.assertEqual(p.observe('src',ROWS,NOW),(2,'unchanged'))
        self.assertEqual((p.pending,p.writes),([],0))

    def test_row_order_does_not_change_the_hash(self):
        p=publisher((generation(ROWS),NOW.isoformat()))
        self.assertEqual(p.observe('src',dict(reversed(list(ROWS.items()))),NOW)[1],'unchanged')

    def test_hash_mismatch_writes_a_new_generation_and_deletes_the_old(self):
        p=publisher(('old',NOW.isoformat()))
        self.assertEqual(p.observe('src',ROWS,NOW),(2,'updated'))
        self.assertEqual(sum(l.startswith('INSERT OR IGNORE') for l in p.pending),2)
        self.assertTrue(any(l.startswith('DELETE FROM kore_feed_row') for l in p.pending))
        self.assertEqual(p.writes,5)

    def test_unknown_source_is_inserted_without_a_delete_estimate(self):
        p=publisher()
        self.assertEqual(p.observe('src',ROWS,NOW)[1],'updated')
        self.assertEqual(p.writes,3)

    def test_unchanged_source_is_restamped_only_after_the_heartbeat(self):
        old=(NOW-dt.timedelta(days=sync.HEARTBEAT_DAYS+1)).isoformat()
        p=publisher((generation(ROWS),old))
        self.assertEqual(p.observe('src',ROWS,NOW)[1],'unchanged')
        self.assertEqual(p.writes,1)
        self.assertFalse(any(l.startswith(('INSERT OR IGNORE','DELETE')) for l in p.pending))

def row(name,error=None,status='updated'):
    return (name,1,error,None if error else status)

class Policy(unittest.TestCase):
    def asus(self,failed,total,code=' HTTP Error 451: '):
        return [row(f'asus:m{i}',code if i<failed else None) for i in range(total)]

    def test_partial_451_below_threshold_is_green(self):
        results=[row('lvfs'),row('lianli')]+self.asus(4,10)
        summary,code=sync.summarize(results,10,7)
        self.assertEqual((code,summary['status'],summary['asus_451_count'],summary['failed']),(0,'degraded',4,4))

    def test_lvfs_failure_is_red(self):
        self.assertEqual(sync.summarize([row('lvfs','boom')]+self.asus(0,4),4,0)[1],1)

    def test_peripheral_failure_is_red(self):
        self.assertEqual(sync.summarize([row('lvfs'),row('keychron-he','boom')]+self.asus(0,4),4,0)[1],1)

    def test_asus_above_half_is_red(self):
        summary,code=sync.summarize([row('lvfs')]+self.asus(6,10),10,0)
        self.assertEqual(code,1)
        self.assertIn('exceed 50%',summary['reasons'][0])

    def test_exactly_half_is_still_green(self):
        self.assertEqual(sync.summarize([row('lvfs')]+self.asus(5,10),10,0)[1],0)

    def test_no_asus_success_is_red(self):
        self.assertEqual(sync.summarize([row('lvfs')]+self.asus(1,1),1,0)[1],1)

    def test_clean_run_is_ok(self):
        summary,code=sync.summarize([row('lvfs',status='unchanged')]+self.asus(0,3),3,0)
        self.assertEqual((code,summary['status'],summary['unchanged'],summary['updated']),(0,'ok',1,3))

if __name__=='__main__':
    unittest.main()
