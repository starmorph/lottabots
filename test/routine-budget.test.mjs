import test from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_UNATTENDED_POLICY,normalizeUnattendedPolicy,budgetDay,unattendedBudgetDecision} from '../src/budgets/policy.ts';
const now=Date.parse('2026-11-10T08:00:00Z');
const policy={...DEFAULT_UNATTENDED_POLICY,enforced:true,rateVersion:'verified-test-rates-v1'};
const quote={enforced:true,rateVersion:policy.rateVersion,maxCostMicros:500_000,maxDurationSeconds:1200,validUntil:now+3_600_000};
const decide=overrides=>unattendedBudgetDecision({policy,now,committedMicros:0,quote,...overrides});
test('unattended execution fails closed until real spend bounds exist',()=>{
 assert.equal(decide({policy:DEFAULT_UNATTENDED_POLICY}).reason,'budget_not_ready');
 for(const bad of [undefined,{}, {...quote,enforced:false},{...quote,rateVersion:'changed'}, {...quote,maxCostMicros:0},{...quote,maxDurationSeconds:1201}])assert.equal(decide({quote:bad}).reason,'cost_bound_unavailable');
 assert.equal(decide({quote:{...quote,validUntil:now+1000}}).reason,'cost_quote_expired');
});
test('the shared five dollar budget counts reservations and permits its exact boundary',()=>{
 const accepted=decide({committedMicros:4_500_000});assert.equal(accepted.allowed,true);assert.equal(accepted.remainingMicros,0);assert.equal(accepted.reservation.amountMicros,500_000);
 assert.equal(decide({committedMicros:4_500_001}).reason,'daily_budget_exhausted');
 assert.equal(decide({committedMicros:6_000_000}).remainingMicros,0);
 for(const committedMicros of [-1,NaN,Infinity,0.1,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>decide({committedMicros}));
});
test('budget day follows Paris including DST and blocks unreserved midnight spillover',()=>{
 assert.equal(budgetDay(Date.parse('2026-03-29T22:30:00Z'),'Europe/Paris'),'2026-03-30');
 assert.equal(budgetDay(Date.parse('2026-10-25T22:30:00Z'),'Europe/Paris'),'2026-10-25');
 const late=Date.parse('2026-11-10T22:50:00Z');assert.equal(decide({now:late,quote:{...quote,validUntil:late+3_600_000}}).reason,'budget_day_boundary');
 assert.throws(()=>budgetDay('2026-11-10','Europe/Paris'));
});
test('budget configuration rejects ambiguous or malformed monetary values',()=>{
 assert.equal(normalizeUnattendedPolicy().dailyLimitMicros,5_000_000);
 for(const values of [{dailyLimitMicros:5.5},{dailyLimitMicros:-1},{dailyLimitMicros:'5'},{dailyLimitMicros:Infinity},{timeZone:'+01:00'},{timeZone:'invalid'},{enforced:'true'},{enforced:true}])assert.throws(()=>normalizeUnattendedPolicy({...DEFAULT_UNATTENDED_POLICY,...values}));
});
