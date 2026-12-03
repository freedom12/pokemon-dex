/**
 * 特殊系列：不并入主系列，单独分组展示（按此顺序）
 */
export const SPECIAL_SERIES_IDS = ['tcgp', 'tk', 'pop', 'mc', 'misc']

/**
 * 系列内的附属 set 匹配规则
 * 命中的 set 会在系列页中单独分组显示（如宣传卡、训练家套牌、能量卡）
 */
export const MAIN_SERIES_SUB_PATTERNS = [
  { key: 'promo', match: /promo/i },
  { key: 'trainer', match: /trainer kit/i },
  { key: 'energy', match: /energy/i },
]
