export type TakagiPetMood = 'hiss' | 'happy';

/** Pick once per petting bout, never once per rendered frame. */
export class TakagiPetReaction {
  private mood: TakagiPetMood | null = null;
  private sessionId: number | undefined;
  private readonly random: () => number;

  constructor(random: () => number = Math.random) {
    this.random = random;
  }

  public reset(): void {
    this.mood = null;
    this.sessionId = undefined;
  }

  public update(energy: number, sessionId?: number): TakagiPetMood | null {
    if (energy <= 0.08) {
      this.mood = null;
      this.sessionId = sessionId;
      return null;
    }
    if (energy <= 0.15) return null;
    if (this.mood === null || (sessionId !== undefined && sessionId !== this.sessionId)) {
      this.mood = this.random() < 1 / 3 ? 'hiss' : 'happy';
      this.sessionId = sessionId;
    }
    return this.mood;
  }
}
