export function viewportScale(width: number) {
  return width < 768 ? 1 : Math.min(width / 1280, 1);
}

export function applyViewportScale() {
  const update = () => {
    document.documentElement.style.setProperty("--viewport-scale", String(viewportScale(window.innerWidth)));
  };
  update();
  window.addEventListener("resize", update);
}
