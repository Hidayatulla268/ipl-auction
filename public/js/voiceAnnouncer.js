const FEMALE_HINTS = [
  'neerja',
  'heera',
  'priya',
  'kavya',
  'aditi',
  'raveena',
  'female',
  'woman',
  'jenny',
  'aria',
  'libby',
  'sonia',
  'hazel',
  'susan',
  'zira',
  'samantha',
  'victoria',
  'karen',
  'serena',
  'kate',
  'moira',
  'tessa',
  'fiona',
  'ava',
  'allison',
  'emma',
  'natasha',
  'clara',
];

export function formatSpokenAmount(cr) {
  const num = Math.round(Number(cr || 0) * 100) / 100;
  if (num < 1) {
    const lakhs = Math.round(num * 100);
    return `${lakhs} Lakhs`;
  }
  const wholeCr = Math.floor(num);
  const remLakhs = Math.round((num - wholeCr) * 100);
  const crWord = wholeCr === 1 ? '1 Crore' : `${wholeCr} Crore`;
  if (remLakhs === 0) return crWord;
  return `${crWord} ${remLakhs} Lakhs`;
}

class FemaleVoiceAnnouncer {
  constructor() {
    this.enabled = true;
    this.selectedVoice = null;
    this.speakTimer = null;
    this.baseRate = 1.25;
    this.basePitch = 1.04;
    this.#bindVoices();
  }

  #bindVoices() {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const pick = () => {
      const voices = window.speechSynthesis.getVoices() || [];
      if (voices.length === 0) return;

      const enVoices = voices.filter((v) =>
        (v.lang || '').toLowerCase().startsWith('en')
      );
      const pool = enVoices.length > 0 ? enVoices : voices;

      // Prioritize smooth Neural/Natural/Online/Google female voices
      const score = (v) => {
        const name = (v.name || '').toLowerCase();
        const lang = (v.lang || '').toLowerCase();
        let s = 0;
        if (lang.includes('en-in')) s += 45;
        else if (lang.includes('en-gb')) s += 25;
        else if (lang.includes('en-au')) s += 18;
        if (FEMALE_HINTS.some((h) => name.includes(h))) s += 110;
        if (name.includes('natural') || name.includes('neural') || name.includes('online')) {
          s += 55;
        }
        if (name.includes('enhanced') || name.includes('premium') || name.includes('google')) {
          s += 30;
        }
        if (
          name.includes('male') ||
          name.includes('david') ||
          name.includes('mark') ||
          name.includes('rishi') ||
          name.includes('prabhat') ||
          name.includes('george') ||
          name.includes('ryan')
        ) {
          s -= 120;
        }
        return s;
      };

      pool.sort((a, b) => score(b) - score(a));
      this.selectedVoice = pool[0];
    };

    pick();
    if (typeof window.speechSynthesis.addEventListener === 'function') {
      window.speechSynthesis.addEventListener('voiceschanged', pick);
    } else {
      window.speechSynthesis.onvoiceschanged = pick;
    }
  }

  toggle() {
    this.enabled = !this.enabled;
    if (!this.enabled) this.stop();
    return this.enabled;
  }

  stop() {
    if (this.speakTimer) {
      clearTimeout(this.speakTimer);
      this.speakTimer = null;
    }
    if (typeof window !== 'undefined' && window.AndroidTTS) {
      try {
        window.AndroidTTS.stop();
      } catch {
        // ignore bridge error
      }
      return;
    }
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
  }

  speak(text, { interrupt = true, rate = this.baseRate, pitch = this.basePitch } = {}) {
    if (!this.enabled) return;
    if (typeof window !== 'undefined' && window.AndroidTTS) {
      try {
        window.AndroidTTS.speak(String(text), Number(rate), Number(pitch), Boolean(interrupt));
      } catch {
        // ignore bridge error
      }
      return;
    }
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;

    const dispatch = () => {
      try {
        const u = new SpeechSynthesisUtterance(text);
        if (this.selectedVoice) u.voice = this.selectedVoice;
        u.lang = this.selectedVoice?.lang || 'en-IN';
        u.rate = rate;
        u.pitch = pitch;
        u.volume = 0.92;
        window.speechSynthesis.speak(u);
      } catch {
        // ignore synthesis errors in restricted environments
      }
    };

    if (this.speakTimer) {
      clearTimeout(this.speakTimer);
      this.speakTimer = null;
    }

    if (interrupt && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) {
      window.speechSynthesis.cancel();
      // Small buffer prevents clipped first syllables and audio crackle on Chrome/Edge
      this.speakTimer = setTimeout(dispatch, 35);
    } else {
      dispatch();
    }
  }

  announceSet(setLabel, count) {
    this.speak(`Now presenting ${setLabel}, with ${count} players in this set.`, {
      interrupt: true,
    });
  }

  announcePlayer(player, isNewSet = false) {
    const roleSpoken =
      player.role === 'BAT'
        ? 'Batter'
        : player.role === 'BOWL'
        ? 'Bowler'
        : player.role === 'AR'
        ? 'All Rounder'
        : 'Wicket Keeper';
    const baseText = formatSpokenAmount(player.basePrice);
    this.speak(
      `Next player, ${player.name}, ${roleSpoken} from ${player.country}. Base price is ${baseText}.`,
      { interrupt: !isNewSet }
    );
  }

  announceBid(amountCr, teamName) {
    this.speak(`${formatSpokenAmount(amountCr)}, with ${teamName}.`, {
      interrupt: true,
      rate: this.baseRate,
    });
  }

  announceGoingOnce() {
    if (typeof window !== 'undefined' && window.speechSynthesis?.speaking) return;
    this.speak('Going once.', { interrupt: false, rate: this.baseRate });
  }

  announceGoingTwice() {
    this.speak('Going twice, last call.', { interrupt: true, rate: this.baseRate });
  }

  announceHammer(res) {
    if (res.sold) {
      const priceText = formatSpokenAmount(res.price);
      if (res.viaRtm) {
        this.speak(
          `Right to match confirmed. ${res.player.name} stays with ${res.franchise.name} for ${priceText}.`,
          { interrupt: true }
        );
      } else {
        this.speak(
          `Sold. ${res.player.name} goes to ${res.franchise.name} for ${priceText}.`,
          { interrupt: true }
        );
      }
    } else {
      this.speak(`${res.player.name} goes unsold.`, { interrupt: true });
    }
  }

  announceRtmOffer(rtmTeamName, playerName, priceCr) {
    this.speak(
      `Right to match option for ${rtmTeamName}, on ${playerName}, at ${formatSpokenAmount(
        priceCr
      )}.`,
      { interrupt: true }
    );
  }
}

export const voiceAnnouncer = new FemaleVoiceAnnouncer();
