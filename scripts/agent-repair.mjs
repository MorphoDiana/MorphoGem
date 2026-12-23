// One tracker per run. Conversations follow the part across stages; scores do not.
export function createRepairTracker() {
  const sessions = new Map();
  const histories = new Map();

  function conversation(partId) {
    return sessions.get(partId || '') || '';
  }

  function remember(partId,conversationId) {
    if (conversationId) sessions.set(partId || '',conversationId);
  }

  // Use the upstream checkpoint as lineageKey, not a same-stage repair's parent.
  function observe(asset,choice,lineageKey='') {
    const part = asset.partId || '';
    const key = JSON.stringify([part,asset.stage,lineageKey]);
    let history = histories.get(key);
    if (!history) {
      history = {seen:new Set(),stale:0};
      histories.set(key,history);
    }

    let rotate = false;
    if (!history.seen.has(asset.id)) {
      history.seen.add(asset.id);
      const previous = history.best;
      // Even an unscored first build is a fallback until a scored one exists.
      if (!previous || (Number.isFinite(asset.score) &&
          (!Number.isFinite(previous.score) || asset.score > previous.score))) {
        history.best = asset;
        history.choice = structuredClone(choice);
        history.stale = 0;
      } else {
        // Report 2 on rotation; start the next pair only on a new attempt.
        history.stale = history.stale === 2 ? 1 : history.stale + 1;
        if (history.stale === 2) {
          sessions.delete(part);
          rotate = true;
        }
      }
    }
    return {best:history.best,choice:structuredClone(history.choice),
      rolledBack:history.best.id !== asset.id,rotate,stale:history.stale};
  }

  return {conversation,remember,observe};
}
