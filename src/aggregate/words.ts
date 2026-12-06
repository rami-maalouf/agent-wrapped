// words that say nothing about how a person talks to agents.
export const STOPWORDS = new Set(
  `the and for that this with you your not but have has had are was were will would can could should from they them their there
  what when where which who why how all any some one two also just like get got make made use used using into out about over than then
  its it's i'm i've i'll don't doesn't didn't can't won't isn't aren't let's that's there's it'll we're you're they're
  our ours his her she him because been being both each few more most other such only own same too very via per yet still even
  does did doing done want wants need needs know think see say said way thing things lot bit yes yeah okay now here well much many
  these those while after before again once off down under above between through during without within along across
  going go goes gonna really actually basically kind sort maybe something anything everything nothing someone
  may might must shall able every already always never ever sure right please thanks thank
  new look looks let i'd good give time inside add run take first work working works change changes update check find show tell try keep put set create read write open start end point part call mean seems feel help back next last different better best current instead around great nice little long down fine getting called based please thing stuff around pretty guess
  file files code line lines http https www com`.split(/\s+/),
);

export const SWEARS = new Set(
  "fuck fucking fucked fuckin shit shitty bullshit damn dammit goddamn crap wtf hell bitch ass asshole stupid dumb idiot garbage trash".split(" "),
);
