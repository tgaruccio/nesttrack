#!/bin/bash
# Build the SFX pack in ~/vs/sfx (once per session/machine). All sounds are CC0 (Kenney Interface Sounds) or synthesized here — safe for social/YouTube.
set -e
S=~/vs/sfx; mkdir -p $S; cd $S
if [ ! -d kenney ]; then
  git clone -q --depth 1 https://github.com/Calinou/kenney-interface-sounds /tmp/kis_$$ && mv /tmp/kis_$$/addons/kenney_interface_sounds kenney && cp /tmp/kis_$$/addons/kenney_interface_sounds/../../LICENSE.txt kenney/ 2>/dev/null || true
fi
K=kenney; f() { ffmpeg -v error -y "$@"; }
norm="aresample=48000,aformat=channel_layouts=stereo"
# CC0 picks (Kenney)
f -i $K/drop_002.wav  -af "$norm" pop.wav           # bubbly pop: text/graphic appears
f -i $K/click_002.wav -af "$norm" click.wav         # UI click: screen-recording clicks
f -i $K/tick_002.wav  -af "$norm" tick.wav          # list items / counters
f -i $K/confirmation_002.wav -af "$norm" ding.wav   # positive reveal
f -i $K/glitch_002.wav -af "$norm" glitch.wav       # glitch transition
f -i $K/error_004.wav -af "$norm" wrong.wav         # "nope" / myth busted
# Synthesized (original)
f -f lavfi -i "anoisesrc=d=0.55:c=pink:a=0.9:r=48000" -af "bandpass=f=900:w=1.2,highpass=f=250,lowpass=f=7000,afade=t=in:d=0.28:curve=exp,afade=t=out:st=0.28:d=0.27:curve=qsin,volume=2.2,$norm" whoosh.wav
f -f lavfi -i "anoisesrc=d=0.22:c=white:a=0.9:r=48000" -af "highpass=f=1200,lowpass=f=9000,afade=t=in:d=0.08:curve=exp,afade=t=out:st=0.08:d=0.14,volume=1.6,$norm" whip.wav
f -f lavfi -i "aevalsrc='0.35*sin(2*PI*(200*t+400*t*t))*t/1.6':s=48000:d=1.6" -f lavfi -i "anoisesrc=d=1.6:c=pink:a=0.4:r=48000" -filter_complex "[1]highpass=f=600,volume='t/1.6':eval=frame[n];[0][n]amix=inputs=2:normalize=0,afade=t=out:st=1.5:d=0.1,$norm" riser.wav
f -f lavfi -i "aevalsrc='0.9*sin(2*PI*(70*t-25*t*t))*exp(-t*5)':s=48000:d=0.8" -f lavfi -i "anoisesrc=d=0.12:c=brown:a=0.8:r=48000" -filter_complex "[1]lowpass=f=900,afade=t=out:d=0.12[n];[0][n]amix=inputs=2:normalize=0,$norm" boom.wav

f -f lavfi -i "aevalsrc='0.6*sin(2*PI*(500*t+2200*t*t))*lt(t,0.13)+0.6*sin(2*PI*(900*(t-0.13)-1300*(t-0.13)*(t-0.13)))*gte(t,0.13)':s=48000:d=0.34" -f lavfi -i "anoisesrc=d=0.34:c=white:a=0.35:r=48000" -filter_complex "[1]highpass=f=2000[n];[0][n]amix=inputs=2:duration=first,tremolo=f=28:d=0.6,afade=t=out:st=0.24:d=0.1,$norm" scratch.wav   # record scratch (freeze frames)
# Peak-normalize every effect to -3 dBFS so gainDb means the same thing for all of them
for x in $S/*.wav; do
  pk=$(ffmpeg -i "$x" -af volumedetect -f null - 2>&1 | awk '/max_volume/{print $5}')
  g=$(python3 -c "print(round(-3-($pk),2))"); ffmpeg -v error -y -i "$x" -af "volume=${g}dB" "$x.n.wav" && mv "$x.n.wav" "$x"
done
echo SFX-OK
