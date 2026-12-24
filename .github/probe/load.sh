# Temporary: how busy the Mac is while the room is held.
while sleep 4; do date +%T; sysctl -n vm.loadavg; top -l 2 -s 1 -n 7 -o cpu -stats pid,command,cpu | awk '/^CPU usage/{l=$0} /^PID/{n++} n==2{print "   " $0} END{print l}'; done
