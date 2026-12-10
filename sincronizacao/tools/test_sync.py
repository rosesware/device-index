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

import json

ASUS_REPLY=json.dumps({'Status':'SUCCESS','Result':{'Obj':[{'Name':'BIOS','Files':[
    {'Version':'4004','ReleaseDate':'2026/09/21','IsRelease':'1'},{'Version':'4101','ReleaseDate':'2026/12/01','IsRelease':'0'},
    {'Version':'3902','ReleaseDate':'2026/05/01','IsRelease':'1'},{'Version':'Beta','ReleaseDate':'2026/12/02','IsRelease':'1'}]},
    {'Name':'Driver','Files':[{'Version':'9999','ReleaseDate':'2026/12/05','IsRelease':'1'}]}]}})
TARGETS=[{'id':'asus-tuf-gaming-b650-plus-wifi','model':'TUF GAMING B650-PLUS WIFI'},{'id':'asus-rog-strix-b650e-f-gaming-wifi','model':'ROG STRIX B650E-F GAMING WIFI'}]
T0=dt.datetime(2026,12,10,4,30,tzinfo=dt.timezone.utc)

class ReleaseIndex(unittest.TestCase):
    def test_the_stable_release_is_chosen_like_the_static_updater(self):
        self.assertEqual(sync.asus_release(ASUS_REPLY),{'version':'4004','date':'2026-09-21'})
        self.assertIsNone(sync.asus_release(json.dumps({'Status':'FAIL'})))

    def test_a_success_carries_the_publication_and_its_own_evidence(self):
        index=sync.release_index(TARGETS,{'TUF GAMING B650-PLUS WIFI':{'release':{'version':'4004','date':'2026-09-21'},'error':None}},None,T0)
        e=index['entries']['asus-tuf-gaming-b650-plus-wifi']
        self.assertEqual((e['version'],e['releaseDate'],e['via'],e['official'],e['state'],e['verifiedAt'],e['checkedAt']),('4004','2026-09-21','asus',True,'updated','2026-12-10T04:30:00Z','2026-12-10T04:30:00Z'))
        self.assertNotIn('asus-rog-strix-b650e-f-gaming-wifi',index['entries'],'a board with no outcome is not listed')

    def test_the_same_publication_seen_again_is_unchanged_with_todays_check(self):
        outcome={'TUF GAMING B650-PLUS WIFI':{'release':{'version':'4004','date':'2026-09-21'},'error':None}}
        first=sync.release_index(TARGETS,outcome,None,T0)
        again=sync.release_index(TARGETS,outcome,first,T0+dt.timedelta(days=1))
        e=again['entries']['asus-tuf-gaming-b650-plus-wifi']
        self.assertEqual((e['state'],e['verifiedAt']),('unchanged','2026-12-11T04:30:00Z'))

    def test_a_failed_attempt_keeps_the_last_observation_and_its_date(self):
        first=sync.release_index(TARGETS,{'TUF GAMING B650-PLUS WIFI':{'release':{'version':'4004','date':'2026-09-21'},'error':None}},None,T0)
        failed=sync.release_index(TARGETS,{'TUF GAMING B650-PLUS WIFI':{'release':None,'error':'HTTP Error 451: '}},first,T0+dt.timedelta(days=1))
        e=failed['entries']['asus-tuf-gaming-b650-plus-wifi']
        self.assertEqual((e['state'],e['version'],e['verifiedAt'],e['checkedAt']),('failed','4004','2026-12-10T04:30:00Z','2026-12-11T04:30:00Z'))
        never=sync.release_index(TARGETS,{'TUF GAMING B650-PLUS WIFI':{'release':None,'error':'x'}},None,T0)
        self.assertEqual(never['entries'],{},'no earlier success, nothing to carry')

    def test_only_the_exact_catalog_model_is_listed(self):
        index=sync.release_index(TARGETS,{'TUF GAMING B650-PLUS':{'release':{'version':'1','date':None},'error':None}},None,T0)
        self.assertEqual(index['entries'],{})
