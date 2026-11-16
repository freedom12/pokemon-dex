const BASE = import.meta.env.BASE_URL

/** 远程宝可梦图标 URL → 本地 tmp/pm 候选文件 */
export function pokemonTmpIconUrls(src: string): string[] {
  const match = src.match(/icon(\d{4})_f(\d{2})_s(\d)\.png(?:\?.*)?$/i)
  if (!match) return []
  const [, dex, form, gender] = match
  const stem = `img/tmp/pm/ui_PokeIcon_02_${dex}_${form}_${gender}`
  return [`${BASE}${stem}.png`, `${BASE}${stem}_S.png`]
}

/** 远程道具图标 URL → 本地 tmp/item 候选文件 */
export function itemTmpIconUrls(src: string): string[] {
  const match = src.match(/item_(\d{4})\.png(?:\?.*)?$/i)
  if (!match) return []
  const id = match[1]
  return [
    `${BASE}img/tmp/item/ui_ItemIcon_01_${id}.png`,
    `${BASE}img/tmp/item/ui_ItemIcon_02_${id}.png`,
  ]
}
