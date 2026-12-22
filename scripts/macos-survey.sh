#!/bin/bash
# Temporary: finds a way to load an agent on a runner that gives it a managed code requirement, as a login does.
[ "$GITHUB_ACTIONS" = true ] || { echo "only on a runner"; exit 1; }
csrutil status; D=/Users/Shared/kt; mkdir -p $D; chmod 755 $D
props() { sudo launchctl print $1 2>&1 | grep -E "^	(state|runs|last exit [a-z]*|last terminating signal|properties) =|Could not find" | tr -d '\t' | paste -sd';' -; }
echo "== jobs that this login loaded"
launchctl print gui/$(id -u) | awk '/^\tservices = \{/{f=1;next} f&&/^\t\}/{exit} f{print $3}' | grep -v "^com.apple\|^application" | while read -r l; do echo "$l: $(props gui/$(id -u)/$l)"; done
cat > $D/p.c <<'C'
#include <stdio.h>
#include <signal.h>
#include <unistd.h>
#include <time.h>
static volatile sig_atomic_t how; static void h(int s){how=s;}
int main(int c,char**v){signal(SIGUSR1,h);signal(SIGUSR2,h);printf("%ld %s pid=%d\n",(long)time(0),V,getpid());fflush(stdout);
for(;;){while(!how)usleep(50000);int n=how;how=0;if(n==SIGUSR1)return 0;execv(v[0],v);return 9;}}
C
for v in 1 2; do mkdir $D/$v; (cd $D/$v && cc -DV="\"v$v\"" ../p.c -o a.out); done
NAME='<key>SpawnConstraint</key><dict><key>signing-identifier</key><string>a.out</string></dict>'
HEAD='<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>'
steps() { # domain/label, program
echo "$1 loaded: $(props $1)"; sleep 9; sudo cp $D/2/a.out $2.new; sudo mv -f $2.new $2; sudo launchctl kill SIGUSR1 $1; sleep 3; echo "$1 swap, exit: $(props $1)"; sleep 10; echo "$1 +13 s: $(props $1)"; }
user() { # a second user, whose agents launchd loads when it makes the domain
sudo sysadminctl -addUser kt2 -password "$(uuidgen)" 2>/dev/null; sudo createhomedir -c -u kt2 >/dev/null 2>&1; N=$(id -u kt2); A=/Users/kt2/Library/LaunchAgents; sudo -u kt2 mkdir -p $A
for t in plain name; do sudo -u kt2 mkdir -p /Users/kt2/$t; sudo -u kt2 cp $D/1/a.out /Users/kt2/$t/job; X=; [ $t = name ] && X=$NAME
echo "$HEAD<key>Label</key><string>dev.kitshn-test.$t</string><key>ProgramArguments</key><array><string>/Users/kt2/$t/job</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>LimitLoadToSessionType</key><array><string>Aqua</string><string>Background</string></array>$X</dict></plist>" | sudo -u kt2 tee $A/dev.kitshn-test.$t.plist >/dev/null; done
sudo launchctl print user/$N >/dev/null 2>&1 && { echo "user domain exists already"; sudo launchctl bootout user/$N; sleep 2; }
for d in gui user; do sudo launchctl bootstrap $d/$N; echo "bootstrap $d: $?"; sleep 3; done
for d in gui user; do for t in plain name; do echo "$d $t: $(props $d/$N/dev.kitshn-test.$t)"; done; done
for d in gui user; do sudo launchctl print $d/$N/dev.kitshn-test.plain >/dev/null 2>&1 && { for t in plain name; do steps $d/$N/dev.kitshn-test.$t /Users/kt2/$t/job & done; wait; break; }; done; }
app() { # an app that registers its own agent
t=$1; B=$D/$t.app/Contents; mkdir -p $B/MacOS $B/Library/LaunchAgents; cp $D/1/a.out $B/MacOS/job; X=; [ $t = appname ] && X=$NAME
echo "$HEAD<key>CFBundleIdentifier</key><string>dev.kitshn-test.$t</string><key>CFBundleExecutable</key><string>reg</string><key>CFBundleName</key><string>$t</string></dict></plist>" > $B/Info.plist
echo "$HEAD<key>Label</key><string>dev.kitshn-test.$t</string><key>BundleProgram</key><string>Contents/MacOS/job</string><key>RunAtLoad</key><true/><key>KeepAlive</key><true/>$X</dict></plist>" > $B/Library/LaunchAgents/a.plist
echo 'import ServiceManagement
let s = SMAppService.agent(plistName: "a.plist")
do { try s.register() } catch { print("register: \(error)") }
print("status \(s.status.rawValue)")' > $D/$t.swift
swiftc $D/$t.swift -o $B/MacOS/reg 2>&1 | grep error; codesign -f -s - $D/$t.app 2>&1 | grep -v replacing; $B/MacOS/reg; sleep 3; steps gui/$(id -u)/dev.kitshn-test.$t $B/MacOS/job; }
for t in user "app app" "app appname"; do $t > "$D/${t// /-}.out" 2>&1 & done; wait
for t in user "app app" "app appname"; do echo "== $t"; cat "$D/${t// /-}.out"; done
echo "== launchd"; sudo log show --last 3m --style compact --predicate '(process == "launchd" AND eventMessage CONTAINS "kitshn-test" AND (eventMessage CONTAINS "LWCR" OR eventMessage CONTAINS "Violation, error"))' | grep -v "removing service\|xpcproxy" | cut -c1-260 | head -30
