/** 隐藏加载失败的图片，避免显示浏览器默认的破损图标 */
export function hideBrokenImage(event: Event) {
  const img = event.target
  if (img instanceof HTMLImageElement) img.style.display = 'none'
}
