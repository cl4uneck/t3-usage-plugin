export function normalizeLang(raw) {
  const s = String(raw ?? '').toLowerCase()
  if (s.startsWith('zh')) return 'zh'
  if (s.startsWith('ru')) return 'ru'
  return 'en'
}

const ru = {
  tabs: { quotas: 'Квоты', usage: 'Расход', agents: 'Агенты', providers: 'Провайдеры' },
  open: 'Открыть монитор', collapse: 'Свернуть', settings: 'Настройки', close: 'Закрыть',
  resetPosition: 'Сбросить позицию', dragMode: 'Перемещение', done: 'Готово',
  size: 'Размер', sizeS: 'S', sizeM: 'M', sizeL: 'L', opacity: 'Прозрачность',
  visibleProviders: 'Видимые провайдеры', checkUpdates: 'Проверять обновления',
  pollInterval: 'Интервал опроса', t3Updated: 'T3 Code обновлён',
  frontendUpdates: 'Обновление / Custom Frontend', frontendVersion: 'Интерфейс T3:',
  copyCommand: 'Скопировать команду обновления', copied: 'Скопировано', shell: 'Оболочка', releases: 'Релизы',
  restore: 'Вернуть встроенный интерфейс можно в любой момент через View → Restore Bundled Frontend.',
  remaining: 'Осталось', used: 'Потрачено', context: 'Контекст', resetAt: 'Сброс',
  noData: 'Нет данных', updateAvailable: 'Доступно обновление', dismiss: 'Скрыть',
  provider: 'Провайдер', account: 'Аккаунт', state: 'Состояние', retry: 'Повторить',
  h24: '24 ч', d7: '7 д', d30: '30 д', d90: '90 д', demo: 'Демо', t3: 'T3 Code',
  language: 'Язык'
}
const en = {
  tabs: { quotas: 'Quotas', usage: 'Usage', agents: 'Agents', providers: 'Providers' },
  open: 'Open monitor', collapse: 'Collapse', settings: 'Settings', close: 'Close',
  resetPosition: 'Reset position', dragMode: 'Drag mode', done: 'Done',
  size: 'Size', sizeS: 'S', sizeM: 'M', sizeL: 'L', opacity: 'Opacity',
  visibleProviders: 'Visible providers', checkUpdates: 'Check for updates',
  pollInterval: 'Poll interval', t3Updated: 'T3 Code updated',
  frontendUpdates: 'Update / Custom Frontend', frontendVersion: 'T3 frontend:',
  copyCommand: 'Copy update command', copied: 'Copied', shell: 'Shell', releases: 'Releases',
  restore: 'Switch back anytime with View → Restore Bundled Frontend.',
  remaining: 'Remaining', used: 'Used', context: 'Context', resetAt: 'Resets',
  noData: 'No data', updateAvailable: 'Update available', dismiss: 'Dismiss',
  provider: 'Provider', account: 'Account', state: 'State', retry: 'Retry',
  h24: '24 h', d7: '7 d', d30: '30 d', d90: '90 d', demo: 'Demo', t3: 'T3 Code',
  language: 'Language'
}
const zh = {
  tabs: { quotas: '配额', usage: '用量', agents: '代理', providers: '提供商' },
  open: '打开监视器', collapse: '折叠', settings: '设置', close: '关闭',
  resetPosition: '重置位置', dragMode: '拖动模式', done: '完成',
  size: '大小', sizeS: 'S', sizeM: 'M', sizeL: 'L', opacity: '不透明度',
  visibleProviders: '可见提供商', checkUpdates: '检查更新',
  pollInterval: '轮询间隔', t3Updated: 'T3 Code 已更新',
  frontendUpdates: '更新 / 自定义前端', frontendVersion: 'T3 前端：',
  copyCommand: '复制更新命令', copied: '已复制', shell: '终端', releases: '发布版本',
  restore: '随时通过 View → Restore Bundled Frontend 恢复内置前端。',
  remaining: '剩余', used: '已用', context: '上下文', resetAt: '重置时间',
  noData: '无数据', updateAvailable: '有可用更新', dismiss: '忽略',
  provider: '提供商', account: '账户', state: '状态', retry: '重试',
  h24: '24 小时', d7: '7 天', d30: '30 天', d90: '90 天', demo: '演示', t3: 'T3 Code',
  language: '语言'
}
const dict = { ru, en, zh }

export const tr = lang => dict[normalizeLang(lang)]
