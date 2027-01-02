import { useEffect, useRef, useState } from 'react';

// Width of a chart wrapper in whole pixels, tracked with a ResizeObserver so
// the x tick fitter (fitAxisTicks in engagementChartRules.js) knows how many
// labels the axis can hold. Returns [ref, widthPx]; widthPx is 0 until the
// first measurement, and the fitter falls back to its conservative width then.
export default function useChartWidth() {
  const ref = useRef(null);
  const [width, setWidth] = useState(0);

  useEffect(function observeWidth() {
    const node = ref.current;
    if (!node) return undefined;
    setWidth(Math.round(node.getBoundingClientRect().width));
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(function onResize(entries) {
      const entry = entries && entries[0];
      const next = entry && entry.contentRect ? entry.contentRect.width : node.getBoundingClientRect().width;
      setWidth(Math.round(next));
    });
    observer.observe(node);
    return function cleanup() {
      observer.disconnect();
    };
  }, []);

  return [ref, width];
}
