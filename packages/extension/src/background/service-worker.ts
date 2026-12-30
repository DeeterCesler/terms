chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'SET_BADGE') {
    const score: number = msg.score;
    const color = score >= 8 ? '#22c55e' : score >= 5 ? '#f59e0b' : '#ef4444';
    // Only on the tab the score is for, or every other tab would show it too.
    const tabId: number = msg.tabId;
    chrome.action.setBadgeText({ text: String(score), tabId });
    chrome.action.setBadgeBackgroundColor({ color, tabId });
  }
});

// Clear badge when navigating to a new page
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    chrome.action.setBadgeText({ text: '', tabId });
  }
});
