import { Minion, type CreateMinionOptions } from "./minion";
import type { MinionSessionFactory } from "./session";
import { MinionDestroyTool } from "./tools/minion_destroy";
import { MinionListTool } from "./tools/minion_list";

const DEFAULT_MINION_LIMIT = 5;

export class MinionRegistry {
  #sessionFactory: MinionSessionFactory;
  #minions = new Map<string, Minion>();
  #minionLimit: number;
  #pending = 0;

  constructor(sessionFactory: MinionSessionFactory, minionLimit = DEFAULT_MINION_LIMIT) {
    this.#minionLimit = minionLimit;
    this.#sessionFactory = sessionFactory;
  }

  async create(options: CreateMinionOptions): Promise<Minion> {
    const count = this.#minions.size + this.#pending;
    if (count >= this.#minionLimit) {
      const message = `Failed to create minion. ${count} of ${this.#minionLimit} minions are in use. Use ${MinionListTool.TOOL_NAME} to see them and ${MinionDestroyTool.TOOL_NAME} to close unused ones.`;
      throw new Error(message);
    }

    this.#pending++;
    try {
      const minion = await Minion.create(this.#sessionFactory, options);
      this.#minions.set(minion.id, minion);
      return minion;
    } finally {
      this.#pending--;
    }
  }

  get(id: string): Minion | undefined {
    return this.#minions.get(id);
  }

  list(): Minion[] {
    return [...this.#minions.values()];
  }

  async destroyMinion(id: string): Promise<void> {
    const minion = this.#minions.get(id);
    if (!minion) {
      throw new Error(`Minion ${id} not found.`);
    }

    this.#minions.delete(id);
    await minion.dispose();
  }

  async dispose(): Promise<void> {
    const minions = [...this.#minions.values()];
    this.#minions.clear();
    await Promise.all(minions.map((minion) => minion.dispose()));
  }
}
