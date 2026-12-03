import { Minion, type CreateMinionOptions } from "./minion";
import type { MinionSessionFactory } from "./session";

export class MinionRegistry {
  #sessionFactory: MinionSessionFactory;
  #minions = new Map<string, Minion>();

  constructor(sessionFactory: MinionSessionFactory) {
    this.#sessionFactory = sessionFactory;
  }

  async create(options: CreateMinionOptions): Promise<Minion> {
    const minion = await Minion.create(this.#sessionFactory, options);
    this.#minions.set(minion.id, minion);
    return minion;
  }

  get(id: string): Minion | undefined {
    return this.#minions.get(id);
  }

  async dispose(): Promise<void> {
    const minions = [...this.#minions.values()];
    this.#minions.clear();
    await Promise.all(minions.map((minion) => minion.dispose()));
  }
}
