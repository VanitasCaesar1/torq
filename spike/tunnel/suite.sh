#!/bin/bash
# The tests of what the tunnel changed, then the CLI's whole suite.
cd "$(dirname "$0")/../../packages/torq-cli" || exit 1
ssh -V
status=0
run() { # name, tests
  local name=$1; shift
  if bun test "$@" > /tmp/$name.log 2>&1; then echo "RESULT PASS 1 $name: $(grep -aE '^ *[0-9]+ (pass|skip|fail)' /tmp/$name.log | tr -s ' \n' ' ')"
  else status=1; grep -aE '^\(fail\)|error:' /tmp/$name.log | head -40; tail -60 /tmp/$name.log; echo "RESULT FAIL 1 $name: $(grep -aE '^ *[0-9]+ (pass|skip|fail)' /tmp/$name.log | tr -s ' \n' ' ')"; fi
}
run affected test/host-tunnel.test.ts test/host-lock.test.ts test/open-link.test.ts test/proxy.test.ts test/host-open.test.ts test/host-client.test.ts test/host-check.test.ts test/host-agent.test.ts test/env.test.ts
run whole
exit $status
