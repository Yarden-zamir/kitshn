#!/bin/bash
# Temporary: which login-loaded agents of the runner carry a managed record, by the kind of their program.
[ "$GITHUB_ACTIONS" = true ] || { echo "only on a runner"; exit 1; }
U=gui/$(id -u); echo "boot $(sysctl -n kern.boottime | sed 's/.*} //'); now $(date)"
for f in ~/Library/LaunchAgents/*.plist /Library/LaunchAgents/*.plist; do l=$(/usr/libexec/PlistBuddy -c 'Print :Label' "$f") || continue
o=$(launchctl print $U/$l 2>/dev/null) || { echo "$l: not loaded"; continue; }; p=$(sed -n 's/^	program = //p' <<<"$o"); pid=$(sed -n 's/^	pid = //p' <<<"$o")
echo "$l | $(dirname "$f") | $(file -b "$p" | head -1 | cut -c1-50) | $(grep "^	properties" <<<"$o") | started $(ps -o lstart= -p "${pid:-0}")"; done
echo "== daemons"; for f in /Library/LaunchDaemons/*.plist; do l=$(sudo /usr/libexec/PlistBuddy -c 'Print :Label' "$f") || continue
o=$(sudo launchctl print system/$l 2>/dev/null) || continue; p=$(sed -n 's/^	program = //p' <<<"$o"); echo "$l | $(file -b "$p" | head -1 | cut -c1-50) | $(codesign -dvv "$p" 2>&1 | grep -E 'Signature=adhoc|^TeamId|Authority=Software' | head -1) | $(grep "^	properties" <<<"$o")"; done
# Login Items after the program of an installed plist changes from a compiled program to a script of the same name.
D=$(mktemp -d); A=~/Library/LaunchAgents/dev.kitshn-test.plist; mkdir -p ~/Library/LaunchAgents $D/new; echo 'int main(){for(;;)sleep(9);}' > $D/p.c; cc -w $D/p.c -o $D/kitshn
printf '#!/bin/sh\nexec "%s" run\n' $D/kitshn > $D/new/kitshn; chmod 755 $D/new/kitshn
w() { echo "<?xml version=\"1.0\"?><!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\"><plist version=\"1.0\"><dict><key>Label</key><string>dev.kitshn-test</string><key>ProgramArguments</key><array><string>$1</string><string>run</string></array><key>RunAtLoad</key><true/></dict></plist>" > $A.new; mv $A.new $A; }
item() { echo "-- $1"; sudo sfltool dumpbtm | grep -B8 -A10 "8.dev.kitshn-test" | grep -E "UUID|Name|Disposition|Identifier|Executable" | sort -u; }
w $D/kitshn; launchctl bootstrap $U $A; sleep 3; item "compiled program"
w $D/new/kitshn; sleep 6; item "plist changed on disk, same job loaded"
launchctl bootout $U/dev.kitshn-test; launchctl bootstrap $U $A; sleep 3; item "loaded again"; launchctl print $U/dev.kitshn-test | grep -E "^	(state|properties|program) ="; ps -o comm= -p $(launchctl print $U/dev.kitshn-test | sed -n 's/^	pid = //p')
launchctl bootout $U/dev.kitshn-test; rm $A
