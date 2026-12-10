import datetime as dt
import hashlib
import json
import unittest

import asus_pilot as pilot
import sync

T0=dt.datetime(2026,12,10,4,17,tzinfo=dt.timezone.utc)
H=lambda n:T0+dt.timedelta(hours=n)
TARGETS=[{'id':'asus-tuf-gaming-b650-plus-wifi','model':'TUF GAMING B650-PLUS WIFI'},{'id':'asus-rog-strix-b650e-f-gaming-wifi','model':'ROG STRIX B650E-F GAMING WIFI'}]
OK={t['model']:{'release':{'version':'4004','date':'2026-09-21'},'error':None} for t in TARGETS}

def run(previous,outcomes,now,manifest=None):
    index=sync.release_index(TARGETS,outcomes,previous,now)
    write=pilot.plan(previous,index,now)
    if not write:
        return index,None,False
    data=pilot.encode(index)
    return index,pilot.build_manifest(data,index,previous,manifest,TARGETS,outcomes,'2026-12-10',now),True

class Pilot(unittest.TestCase):
    def test_a_quiet_hour_writes_nothing_and_the_heartbeat_writes_once_a_day(self):
        first,m,_=run(None,OK,T0)
        _,m1,write=run(first,OK,H(1))
        self.assertFalse(write)
        _,_,write=run(first,OK,H(19))
        self.assertFalse(write)
        _,m2,write=run(first,OK,H(21),m)
        self.assertTrue(write)
        self.assertEqual(m2['observation']['at'],m['observation']['at'],'a heartbeat is freshness, not a new observation')

    def test_a_new_release_is_written_at_once_and_marks_the_observation(self):
        first,m,_=run(None,OK,T0)
        newer={t['model']:{'release':{'version':'4101','date':'2026-12-10'},'error':None} for t in TARGETS[:1]}
        newer[TARGETS[1]['model']]=OK[TARGETS[1]['model']]
        index,m2,write=run(first,newer,H(2),m)
        self.assertTrue(write)
        self.assertEqual(m2['observation']['at'],'2026-12-10T06:17:00Z')
        self.assertEqual(m2['attempt'],{'at':'2026-12-10T06:17:00Z','outcome':'ok'})

    def test_a_failure_is_published_as_a_degraded_state_and_keeps_the_last_success_time(self):
        first,m,_=run(None,OK,T0)
        part={TARGETS[0]['model']:{'release':None,'error':'HTTP Error 451'},TARGETS[1]['model']:OK[TARGETS[1]['model']]}
        index,m2,write=run(first,part,H(1),m)
        self.assertTrue(write, 'a state change is a meaningful write')
        e=index['entries'][TARGETS[0]['id']]
        self.assertEqual((e['state'],e['version'],e['verifiedAt']),('failed','4004','2026-12-10T04:17:00Z'))
        self.assertEqual((m2['attempt']['outcome'],m2['success']['at']),('partial','2026-12-10T04:17:00Z'))
        # the same failure the next hour is not written again
        _,_,write=run(index,part,H(2),m2)
        self.assertFalse(write)
        # nothing read at all
        self.assertEqual(pilot.outcome_of(TARGETS,{t['model']:{'release':None,'error':'x'} for t in TARGETS}),'failed')

    def test_recovery_is_published_at_once_and_each_board_keeps_its_own_evidence(self):
        first,m,_=run(None,OK,T0)
        blocked={TARGETS[0]['model']:{'release':None,'error':'HTTP Error 451'},TARGETS[1]['model']:{'release':{'version':'4004','date':'2026-09-21'},'error':None}}
        down,m1,write=run(first,blocked,H(1),m)
        self.assertTrue(write)
        a,b=down['entries'][TARGETS[0]['id']],down['entries'][TARGETS[1]['id']]
        self.assertEqual((a['state'],a['verifiedAt'],a['checkedAt']),('failed','2026-12-10T04:17:00Z','2026-12-10T05:17:00Z'))
        self.assertEqual((b['state'],b['verifiedAt']),('unchanged','2026-12-10T05:17:00Z'), 'the healthy board is not marked by its neighbour')
        up,m2,write=run(down,OK,H(2),m1)
        self.assertTrue(write, 'recovery is a state change, so it does not wait for the heartbeat')
        self.assertEqual(up['entries'][TARGETS[0]['id']]['state'],'unchanged')
        self.assertEqual((m2['attempt']['outcome'],m2['success']['at']),('ok','2026-12-10T06:17:00Z'))
        self.assertEqual(m2['observation']['at'],m['observation']['at'],'the same publication seen again is not a new observation')
        # a board blocked since the first run has no evidence to carry and is absent, not guessed
        never,_,_=run(None,blocked,T0)
        self.assertNotIn(TARGETS[0]['id'],never['entries'])

    def test_the_manifest_pins_the_exact_bytes_of_the_index(self):
        index,m,_=run(None,OK,T0)
        data=pilot.encode(index)
        self.assertEqual(m['releases'],{'file':'asus-releases.json','bytes':len(data),'sha256':hashlib.sha256(data).hexdigest()})
        self.assertEqual(m['schemaVersion'],1)
        self.assertEqual(json.loads(data)['entries'][TARGETS[0]['id']]['via'],'asus')

if __name__=='__main__':
    unittest.main()
