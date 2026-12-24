// One tracker per run. Conversations follow the part across stages; scores do not.
import {compareQuality, qualityRank} from './agent-quality.mjs';

function buildCandidate(asset, {vetoed = false, passed = false, quality = null} = {}) {
  const isVetoed = Boolean(vetoed || quality?.hardVeto);
  const isPassed = Boolean((passed || quality?.passed) && !isVetoed);
  return {
    ...asset,
    ...(quality ? {resolvedQuality: {...quality, hardVeto: isVetoed, passed: isPassed}} : {hardVeto: isVetoed, passed: isPassed}),
  };
}

export function createRepairTracker({minGain = 0} = {}) {
  const sessions = new Map();
  const histories = new Map();

  function conversation(partId) {
    return sessions.get(partId || '') || '';
  }

  function remember(partId,conversationId) {
    if (conversationId) sessions.set(partId || '',conversationId);
  }

  // Use the upstream checkpoint as lineageKey, not a same-stage repair's parent.
  function observe(asset,choice,lineageKey='',{vetoed = false, passed = false, quality = null} = {}) {
    const part = asset.partId || '';
    const key = JSON.stringify([part,asset.stage,lineageKey]);
    let history = histories.get(key);
    if (!history) {
      history = {seen:new Set(),entries:[],stale:0,bestCandidate:null,bestRank:null};
      histories.set(key,history);
    }

    const candidate = buildCandidate(asset, {vetoed, passed, quality});
    const rank = qualityRank(candidate);
    const effScore = Number.isFinite(rank.effective) ? rank.effective : null;
    const isVetoed = rank.tier === 1;

    let rotate = false;
    if (!history.seen.has(asset.id)) {
      history.seen.add(asset.id);
      history.entries.push({asset, choice: structuredClone(choice)});
      const prevRank = history.bestRank;
      const anchor = history.anchorScore;
      // Exact same total ordering as stageBudget: higher tier/score wins; exact tie retains earlier best.
      const improved = !history.bestCandidate || compareQuality(candidate, history.bestCandidate) > 0;
      const tierPromoted = Boolean(prevRank && rank.tier > prevRank.tier && rank.tier >= 2);
      const meaningful = tierPromoted || !history.bestCandidate || !Number.isFinite(anchor) ||
        (Number.isFinite(effScore) && effScore >= anchor + minGain &&
          (minGain === 0 ? effScore > anchor : true));

      if (improved) {
        history.best = asset;
        history.bestCandidate = candidate;
        history.bestRank = rank;
        history.choice = structuredClone(choice);
      }
      if (improved && meaningful && !isVetoed) {
        history.stale = 0;
        history.anchorScore = effScore ?? undefined;
      } else {
        // Report 2 on rotation; start the next pair only on a new attempt.
        history.stale = history.stale === 2 ? 1 : history.stale + 1;
        if (history.stale === 2) {
          sessions.delete(part);
          history.anchorScore = Number.isFinite(history.bestRank?.effective) ? history.bestRank.effective : undefined;
          rotate = true;
        }
      }
    }
    return {best:history.best,choice:structuredClone(history.choice),
      rolledBack:history.best.id !== asset.id,rotate,stale:history.stale};
  }

  function peekBest({partId = '', stage = '', lineageKey = ''} = {}) {
    const history = histories.get(JSON.stringify([partId || '', stage, lineageKey]));
    return history?.best || null;
  }

  function refreshBest({partId = '', stage = '', lineageKey = ''} = {}, refreshedAsset, {vetoed = false, passed = false, quality = null} = {}) {
    const history = histories.get(JSON.stringify([partId || '', stage, lineageKey]));
    if (!history || !history.best || !refreshedAsset || history.best.id !== refreshedAsset.id) return;
    const prevEff = Number.isFinite(history.bestRank?.effective) ? history.bestRank.effective : null;
    const refreshedCandidate = buildCandidate(refreshedAsset, {vetoed, passed, quality});
    const refreshedRank = qualityRank(refreshedCandidate);
    history.best = refreshedAsset;
    history.bestCandidate = refreshedCandidate;
    history.bestRank = refreshedRank;
    const nextEff = Number.isFinite(refreshedRank.effective) ? refreshedRank.effective : null;
    if (refreshedRank.tier <= 1 || nextEff === null) {
      history.anchorScore = undefined;
    } else if (!Number.isFinite(history.anchorScore) || prevEff === null || Math.abs(history.anchorScore - prevEff) < 0.05 || nextEff < history.anchorScore) {
      history.anchorScore = nextEff;
    }
  }

  function listEntries({partId = '', stage = '', lineageKey = ''} = {}) {
    const history = histories.get(JSON.stringify([partId || '', stage, lineageKey]));
    return history ? history.entries.map(e => ({asset: e.asset, choice: structuredClone(e.choice)})) : [];
  }

  function listStageEntryIds({partId = '', stage = ''} = {}) {
    const ids = new Set();
    const targetPart = partId || '';
    for (const [rawKey, history] of histories.entries()) {
      try {
        const [kPart, kStage] = JSON.parse(rawKey);
        if (kPart !== targetPart || kStage !== stage) continue;
      } catch {
        continue;
      }
      for (const entry of history.entries) {
        if (typeof entry?.asset?.id === 'string' && entry.asset.id) {
          ids.add(entry.asset.id);
        }
      }
    }
    return [...ids];
  }

  function reconcileEntries(
    {partId = '', stage = '', lineageKey = ''} = {},
    refreshedItems = [],
    {excludedIds = null} = {}
  ) {
    const history = histories.get(JSON.stringify([partId || '', stage, lineageKey]));
    if (!history) return;
    const excludedSet = excludedIds instanceof Set
      ? excludedIds
      : (Array.isArray(excludedIds) ? new Set(excludedIds) : null);
    const hasExclusions = Boolean(excludedSet && excludedSet.size > 0);
    if (!hasExclusions && (!Array.isArray(refreshedItems) || !refreshedItems.length)) return;
    if (hasExclusions) {
      history.entries = history.entries.filter(entry => {
        if (excludedSet.has(entry.asset?.id)) {
          history.seen.delete(entry.asset.id);
          return false;
        }
        return true;
      });
      if (!history.entries.length) {
        history.best = null;
        history.bestCandidate = null;
        history.bestRank = null;
        history.choice = null;
        history.anchorScore = undefined;
        return;
      }
    }
    const byId = new Map((Array.isArray(refreshedItems) ? refreshedItems : []).map(item => [item.asset?.id, item]));
    const prevEff = Number.isFinite(history.bestRank?.effective) ? history.bestRank.effective : null;
    let nextBest = null;
    let nextBestCandidate = null;
    let nextBestRank = null;
    let nextChoice = null;
    for (const entry of history.entries) {
      const ref = byId.get(entry.asset.id);
      if (ref?.asset) entry.asset = ref.asset;
      const cand = ref
        ? buildCandidate(ref.asset, {vetoed: ref.vetoed, passed: ref.passed, quality: ref.quality})
        : buildCandidate(entry.asset, {quality: entry.asset.resolvedQuality || null});
      if (!nextBestCandidate || compareQuality(cand, nextBestCandidate) > 0) {
        nextBest = entry.asset;
        nextBestCandidate = cand;
        nextBestRank = qualityRank(cand);
        nextChoice = structuredClone(entry.choice);
      }
    }
    if (nextBest && nextBestCandidate) {
      history.best = nextBest;
      history.bestCandidate = nextBestCandidate;
      history.bestRank = nextBestRank;
      history.choice = nextChoice;
      const nextEff = Number.isFinite(nextBestRank?.effective) ? nextBestRank.effective : null;
      if (!nextBestRank || nextBestRank.tier <= 1 || nextEff === null) {
        history.anchorScore = undefined;
      } else if (!Number.isFinite(history.anchorScore) || prevEff === null || Math.abs(history.anchorScore - prevEff) < 0.05 || nextEff < history.anchorScore) {
        history.anchorScore = nextEff;
      }
    }
  }

  function cloneHistoryEntry(h) {
    return {
      seen: new Set(h.seen),
      entries: h.entries.map(e => ({
        asset: structuredClone(e.asset),
        choice: structuredClone(e.choice),
      })),
      stale: h.stale,
      anchorScore: h.anchorScore,
      best: h.best ? structuredClone(h.best) : h.best,
      bestCandidate: h.bestCandidate ? structuredClone(h.bestCandidate) : null,
      bestRank: h.bestRank ? structuredClone(h.bestRank) : null,
      choice: h.choice ? structuredClone(h.choice) : h.choice,
    };
  }

  function snapshotState() {
    const snapSessions = new Map(sessions);
    const snapHistories = new Map();
    for (const [k, h] of histories.entries()) {
      snapHistories.set(k, cloneHistoryEntry(h));
    }
    return {sessions: snapSessions, histories: snapHistories};
  }

  function restoreState(snapshot) {
    if (!snapshot) return;
    sessions.clear();
    for (const [k, v] of snapshot.sessions.entries()) {
      sessions.set(k, v);
    }
    histories.clear();
    for (const [k, h] of snapshot.histories.entries()) {
      histories.set(k, cloneHistoryEntry(h));
    }
  }

  // Part-scoped transaction snapshot/restore (`Round 61 P2-03`): preserves concurrent sibling parts'
  // builder session updates (`remember(otherPart, ...)`) and histories untouched on rollback!
  function snapshotPartState(partId = '') {
    const p = partId || '';
    const hasSession = sessions.has(p);
    const sessionVal = sessions.get(p);
    const partHistories = new Map();
    for (const [k, h] of histories.entries()) {
      try {
        const parsed = JSON.parse(k);
        if (Array.isArray(parsed) && parsed[0] === p) {
          partHistories.set(k, cloneHistoryEntry(h));
        }
      } catch { /* ignore */ }
    }
    return {part: p, hasSession, sessionVal, histories: partHistories};
  }

  function restorePartState(partId = '', snapshot) {
    if (!snapshot) return;
    const p = snapshot.part ?? (partId || '');
    if (snapshot.hasSession) {
      sessions.set(p, snapshot.sessionVal);
    } else {
      sessions.delete(p);
    }
    for (const k of [...histories.keys()]) {
      try {
        const parsed = JSON.parse(k);
        if (Array.isArray(parsed) && parsed[0] === p && !snapshot.histories.has(k)) {
          histories.delete(k);
        }
      } catch { /* ignore */ }
    }
    for (const [k, h] of snapshot.histories.entries()) {
      histories.set(k, cloneHistoryEntry(h));
    }
  }

  return {
    conversation,
    remember,
    observe,
    peekBest,
    refreshBest,
    listEntries,
    listStageEntryIds,
    reconcileEntries,
    snapshotState,
    restoreState,
    snapshotPartState,
    restorePartState,
  };
}
