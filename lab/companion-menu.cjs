'use strict';

function buildLabMenuItems({
  companionEnabled,
  menuActions,
  menuHandlers,
  openCompanionPanel,
  historyMode = 'separate',
  onSelectHistoryMode = () => {},
}) {
  if (!companionEnabled) {
    return menuActions.map(({ actionId, menuId, label }) => ({
      id: menuId,
      label,
      click: menuHandlers[actionId],
    }));
  }
  const rest = menuActions
    .filter(({ actionId }) => actionId !== 'Connections')
    .map(({ actionId, menuId, label }) => ({
      id: menuId,
      label,
      click: menuHandlers[actionId],
    }));
  return [
    {
      id: 'agy-lab-native-companions',
      label: '第三方模型…',
      click: openCompanionPanel,
    },
    {
      id: 'agy-lab-history-mode',
      label: '对话记录与项目',
      submenu: [
        {
          id: 'agy-lab-history-separate',
          label: '与原版独立',
          type: 'radio',
          checked: historyMode !== 'shared',
          click: () => onSelectHistoryMode('separate'),
        },
        {
          id: 'agy-lab-history-shared',
          label: '与原版同步',
          type: 'radio',
          checked: historyMode === 'shared',
          click: () => onSelectHistoryMode('shared'),
        },
      ],
    },
    ...rest,
  ];
}

module.exports = { buildLabMenuItems };
