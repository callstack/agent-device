# iOS foreground probe preflight

Across 60 cloud samples, the median `uptime` preflight took 97 ms.
The two foreground reads run in parallel, so their preflight times overlap.
Across local runs and 30 nightly runs, about 27,000 foreground reads completed without errors or timeouts.

On one iPhone 16 Pro with Settings open, each checkout ran two warmups and 30 measured `snapshot -i --debug` calls with the same native runner.

| Per snapshot | Base `12fe72efec` | With the skip `58b647f4c8` |
| --- | ---: | ---: |
| Foreground reads | 2 | 2 |
| Foreground preflights | 2 | 0 |
| Median wall time | 591.0 ms | 468.7 ms |
| 90th percentile wall time | 597.5 ms | 503.6 ms |

Median snapshot wall time fell by 122.3 ms (20.7%). [Measurement report](https://github.com/callstack/agent-device/pull/5255)
