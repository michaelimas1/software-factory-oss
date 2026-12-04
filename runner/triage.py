"""Persist preflight estimates and make capacity waits explainable."""
import hashlib
import json

from limits import EFFORT_HEADROOM, capacity_budget, capacity_check
from routing import classify, triage_input


def revision_for(issue, stage, run):
    inputs = [stage, issue['title'], issue.get('description'), run.get('feedback'),
              run.get('inspection'), run.get('proof') if stage == 'review' else None]
    return hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest()


def assess(issue, run, stage):
    revision = revision_for(issue, stage, run)
    cached = run.get('assessment', {})
    if cached.get('revision') == revision and cached.get('round') == run['round']:
        return cached
    prediction = {'source': 'inspection', 'effort': 'small', 'tier': 'routine'} if stage == 'inspect' else classify(triage_input(issue, stage, run))
    assessment = dict(prediction, stage=stage, round=run['round'], revision=revision)
    run['assessment'] = assessment
    return assessment


def reservations(runs, current):
    booked = {}
    for run in runs:
        if run is current or run['stage'] not in ('build', 'inspect', 'review') or run.get('quota_wait'):
            continue
        route = run.get('routes', {}).get(f"{run['stage']}-{run['round']}", {})
        provider = route.get('provider')
        if provider and route.get('runId'):
            effort = route.get('triage', {}).get('effort', 'unknown')
            booked[provider] = booked.get(provider, 0) + EFFORT_HEADROOM[effort]
    return booked


def plan_capacity(run, assessment, reserve, readings, scores, booked, providers, cooldowns, now):
    effort = assessment.get('effort', 'unknown')
    eligible = capacity_budget(effort, reserve, readings, scores, booked)
    ident = f"{run['key']}/{assessment['round']}/{assessment['stage']}/{assessment['revision']}"
    override = run.get('capacity_override') == ident
    if (override and scores) or eligible:
        return (scores if override else eligible), None
    threshold = 100 - reserve - EFFORT_HEADROOM[effort]
    retry_at, provider, windows = capacity_check(readings, providers, cooldowns, threshold, now)
    reason = 'headroom' if windows else 'capacity' if not scores else 'readings_or_active'
    return {}, dict(id=ident, stage=assessment['stage'], reason=reason, retryAt=int(retry_at),
                    provider=provider, windows=windows, canOverride=bool(scores))
