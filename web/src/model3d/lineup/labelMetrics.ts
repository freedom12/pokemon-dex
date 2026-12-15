// ─── 地上名牌的尺寸和摆位：纯数，画名牌和算镜头要多高都用这一份 ──────────────────
//
// 名牌的字照常画在画布上，地上的面片顺着离镜头远近的方向拉长（见 floorLabel.ts 的 place），画面里的字才是方的。
// 字的大小、离模型多远都按画面高度算，所以这些比例同时也是镜头要留出多少地面、退多远的依据（见 frame.ts）。

/** 名字的字在画面里多高，占画面高度的这么多 */
export const LABEL_NAME = 0.03
/** 形态名和身高的字是名字的几成 */
export const LABEL_FORM = 0.6
export const LABEL_HEIGHT = 0.6
export const LABEL_LEADING = 1.3
/** 字的四周留多少，按名字的字高算 */
export const LABEL_PAD_X = 0.25
export const LABEL_PAD_Y = 0.08
/** 名牌离镜头近的那条边，离模型的原点多远（按画面高度的几成算） */
export const LABEL_NEAR = 0.4
/** 名牌的另一头和模型之间留多少 */
export const LABEL_CLEAR = 0.015
/** 模型伸向镜头的那一段只算这么多：脚多半站在包围盒靠里的半截，探出去的多是头、叶子和尾巴 */
export const LABEL_FRONT_SHARE = 0.5
/** 放不下时，缩到原来的这么多还放得下才放 */
export const LABEL_MIN_FIT = 0.45
/**
 * 镜头为名牌退远的底线：最占地方的三行名牌（名字、形态名、身高）至少要能放到这么大。
 * 比 LABEL_MIN_FIT 略大，留一点余量，免得正好卡在收起名牌的门槛上
 */
export const LABEL_VIEW_FIT = LABEL_MIN_FIT + 0.05
/** 画布上名牌内容的高度占画面高度的比例：有形态名时多一行 */
export function labelBlockFraction(withForm: boolean): number {
  return LABEL_NAME * (LABEL_LEADING * (1 + (withForm ? LABEL_FORM : 0) + LABEL_HEIGHT) + 2 * LABEL_PAD_Y)
}
/** 名牌最高的时候（三行都有）占画面高度的比例；镜头按这个最占地方的算才稳妥 */
export const LABEL_MAX_HEIGHT_FRACTION = labelBlockFraction(true)
