#!/bin/bash
# Temporary: what launchd does with each way to replace the program of a LaunchAgent. Runs only on a GitHub runner.
[ "$GITHUB_ACTIONS" = true ] || { echo "only on a runner"; exit 1; }
export D=$(mktemp -d) U=gui/$(id -u); A=~/Library/LaunchAgents; mkdir -p $A; export A
cat > $D/p.c <<'C'
#include <stdio.h>
#include <signal.h>
#include <unistd.h>
#include <time.h>
#include <string.h>
static volatile sig_atomic_t how; static void h(int s){how=s;}
int main(int c,char**v){signal(SIGUSR1,h);signal(SIGUSR2,h);signal(SIGHUP,h);sigset_t s;sigemptyset(&s);sigprocmask(SIG_SETMASK,&s,0);
printf("%ld %s pid=%d\n",(long)time(0),V,getpid());fflush(stdout);
for(;;){while(!how)usleep(50000);int n=how;how=0;
if(n==SIGUSR1)return 0;
if(n==SIGUSR2){execv(v[0],v);return 9;}
if(n==SIGHUP&&!fork()){setsid();execl("/bin/bash","bash",v[2],(char*)0);_exit(1);}}}
C
for v in 1 2; do mkdir $D/$v; (cd $D/$v && cc -DV="\"v$v\"" ../p.c -o a.out); codesign -dvvv $D/$v/a.out 2>&1 | grep -E "^Identifier|flags|^CDHash"; done
NAME='<key>SpawnConstraint</key><dict><key>signing-identifier</key><string>a.out</string></dict>'; export NAME
plist() { # label, extra keys, program arguments
cat > $A/$1.plist <<X
<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>$1</string><key>ProgramArguments</key><array>$3</array>
<key>StandardOutPath</key><string>$W/log</string><key>StandardErrorPath</key><string>$W/log</string><key>RunAtLoad</key><true/><key>KeepAlive</key><true/>$2</dict></plist>
X
}
new() { L=dev.kitshn-test.$1; W=$D/$1; mkdir $W; put 1; plist $L "$2" "${3:-<string>$W/job</string><string>run</string><string>$W/hup.sh</string>}"; launchctl bootstrap $U $A/$L.plist; echo "bootstrap $?"; sleep 2; st "start"; }
put() { cp $D/$1/a.out $W/job.new; mv -f $W/job.new $W/job; }
st() { printf '%-34s ' "$1"; launchctl print $U/$L 2>&1 | grep -E "^	(state|runs|last exit [a-z]*|last terminating signal|properties) =|Could not find" | tr -d '\t' | paste -sd';' -; }
sig() { launchctl kill $1 $U/$L; }
crash() { sleep 10; sig SIGKILL; sleep 4; st "$1"; sleep 10; }
swapexit() { sleep 10; put $1; sig SIGUSR1; sleep 4; st "$2"; sleep 9; st "  +13 s"; }
fin() { launchctl bootout $U/$L; rm -f $A/$L.plist; echo "log: $(tr '\n' ',' < $W/log)"; }
reload() { launchctl bootout $U/$L; put $1; launchctl bootstrap $U $A/$L.plist; echo "bootstrap $?"; sleep 4; st "$2"; }
plain() { new plain; swapexit 2 "swap, exit"; crash "crash after it"; reload 1 "swap, bootout, bootstrap"; fin; }
name() { new name "$NAME"; swapexit 2 "swap, exit"; crash "crash after it"; reload 1 "swap, bootout, bootstrap"; swapexit 2 "swap, exit again"; fin; }
execd() { new execd; sleep 10; put 2; sig SIGUSR2; sleep 3; st "swap, exec"; crash "crash after it"; fin; }
kick() { new kick; put 2; launchctl kickstart -k $U/$L; sleep 4; st "swap, kickstart -k"; fin; }
kickname() { new kickname "$NAME"; put 2; launchctl kickstart -k $U/$L; sleep 4; st "swap, kickstart -k"; fin; }
shell() { new shell "" "<string>/bin/sh</string><string>-c</string><string>exec \"\$0\" run</string><string>$D/shell/job</string>"; swapexit 2 "swap, exit"; fin; }
disk() { new disk; plist $L "$NAME" "<string>$W/job</string><string>run</string><string>$W/hup.sh</string>"; swapexit 2 "plist changed on disk, swap, exit"; fin; }
inside() { new inside; plist $L "$NAME" "<string>$W/job</string><string>run</string><string>$W/hup.sh</string>"; put 2
echo "launchctl bootout $U/$L; echo bootout \$? >> $W/log; for i in 1 2 3 4 5; do launchctl bootstrap $U $A/$L.plist && break; echo again >> $W/log; sleep 1; done" > $W/hup.sh
sig SIGHUP; sleep 5; st "job reloads itself with new plist"; swapexit 1 "then swap, exit"; fin; }
for t in plain name execd kick kickname shell disk inside; do $t > $D/$t.out 2>&1 & done
sleep 20; echo "== Login Items"; sudo -n sfltool dumpbtm 2>/dev/null | grep -B3 -A14 "kitshn-test" | grep -E "Name|Disposition|Identifier|Type" | head -60
wait
for t in plain name execd kick kickname shell disk inside; do echo "== $t"; cat $D/$t.out; done
echo "== launchd"; log show --last 4m --style compact --predicate 'process == "launchd" AND eventMessage CONTAINS "kitshn-test" AND (eventMessage CONTAINS "LWCR" OR eventMessage CONTAINS "Violation, error" OR eventMessage CONTAINS "onstraint is")' | grep -v "removing service\|xpcproxy" | cut -c1-260
echo "== crash reports: $(ls ~/Library/Logs/DiagnosticReports 2>/dev/null | grep -c '^job-')"
