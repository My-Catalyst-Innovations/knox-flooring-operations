import { useLayoutEffect } from "react";
import { useLocation } from "wouter";
import { useLocationProperty } from "wouter/use-browser-location";

function anchorTarget(hash: string) {
  if (!hash || hash === "#") return null;
  try {
    const name = decodeURIComponent(hash.slice(1));
    return (
      document.getElementById(name) ??
      document.getElementsByName(name)[0] ??
      null
    );
  } catch {
    return null;
  }
}

/** Keep one route's scroll position from carrying into a different page or record. */
export function RouteScrollReset() {
  const [location] = useLocation();
  const pathname = location.split(/[?#]/, 1)[0];
  const hash = useLocationProperty(
    () => window.location.hash,
    () => "",
  );

  useLayoutEffect(() => {
    if (!("scrollRestoration" in window.history)) return;
    const previous = window.history.scrollRestoration;
    window.history.scrollRestoration = "manual";
    return () => {
      window.history.scrollRestoration = previous;
    };
  }, []);

  useLayoutEffect(() => {
    const scrollToAnchor = () => {
      const target = anchorTarget(hash);
      if (!(target instanceof HTMLElement)) return false;
      target.scrollIntoView({ block: "start", behavior: "instant" });
      return true;
    };
    if (scrollToAnchor()) return;
    const content = document.getElementById("main-content");
    if (content) {
      content.scrollTop = 0;
      content.scrollLeft = 0;
    }
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
    if (!hash || hash === "#") return;

    // A linked section may arrive after the destination's normal data request.
    const observer = new MutationObserver(() => {
      if (scrollToAnchor()) {
        observer.disconnect();
        window.clearTimeout(timer);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const timer = window.setTimeout(() => observer.disconnect(), 10_000);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [pathname, hash]);
  return null;
}
