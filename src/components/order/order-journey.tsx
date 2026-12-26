import { JOURNEY } from "@/content/public/home";

/**
 * "What happens after you press buy." on the confirmed order's page — S1.8 (prototype/pages/order/demo/index.html:
 * the same six steps, icons and note as Home, whose strings and sheet it uses: src/content/public/home.ts,
 * src/styles/home.css; the page's own measures are in src/styles/order.css). Its first step promises the email that
 * S1.8 sends, so it is shown only once the order is confirmed.
 */
export function OrderJourney() {
  return (
    <section
      className="section section--ink journey"
      id="journey"
      aria-labelledby="journey-title"
    >
      <div className="container">
        <div className="journey__head">
          <h2 id="journey-title">{JOURNEY.heading}</h2>
        </div>
        <ol className="journey__rail">
          {JOURNEY.steps.map((step) => (
            <li className="step" key={step.index}>
              <span className="step__node" aria-hidden="true">
                <svg viewBox="0 0 24 24">
                  {"circles" in step
                    ? step.circles.map((c) => (
                        <circle key={c.cx} cx={c.cx} cy={c.cy} r={c.r} />
                      ))
                    : null}
                  {"rects" in step
                    ? step.rects.map((r) => (
                        <rect
                          key={`${r.x}-${r.y}`}
                          x={r.x}
                          y={r.y}
                          width={r.width}
                          height={r.height}
                          rx={"rx" in r ? r.rx : undefined}
                        />
                      ))
                    : null}
                  {"icon" in step
                    ? step.icon.map((d) => <path key={d} d={d} />)
                    : null}
                </svg>
              </span>
              <span className="step__index">{step.index}</span>
              <h3>{step.title}</h3>
              <p>{step.body}</p>
            </li>
          ))}
        </ol>
        <p className="journey__note">{JOURNEY.note}</p>
      </div>
    </section>
  );
}
