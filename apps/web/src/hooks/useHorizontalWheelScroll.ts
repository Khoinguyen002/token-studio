import { useEffect, useRef } from "react";

/**
 * Cho phép lăn chuột (wheel dọc) để cuộn ngang một dải overflow-x-auto.
 * Mặc định trình duyệt chỉ cuộn ngang khi dùng trackpad/Shift+wheel, nên các
 * dải tab bị tràn sẽ bị cắt cụt và không thể với tới bằng chuột thường.
 *
 * Trả về ref gắn vào element cần cuộn. Không preventDefault khi đã chạm mép
 * để event vẫn bubble lên cho ancestor xử lý tiếp.
 */
export function useHorizontalWheelScroll<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const onWheel = (event: WheelEvent) => {
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 1) return;
      const delta =
        Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (!delta) return;
      const next = Math.min(max, Math.max(0, el.scrollLeft + delta));
      if (next === el.scrollLeft) return;
      event.preventDefault();
      el.scrollLeft = next;
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  return ref;
}

/** Cuộn ngang tối thiểu để `target` nằm trọn trong `container` (không dùng scrollIntoView để tránh kéo cả trang). */
export function scrollIntoViewX(container: HTMLElement, target: HTMLElement): void {
  const box = container.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  if (rect.left < box.left) {
    container.scrollLeft -= box.left - rect.left;
  } else if (rect.right > box.right) {
    container.scrollLeft += rect.right - box.right;
  }
}