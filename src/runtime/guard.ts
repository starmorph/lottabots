/** Shared transaction and authorization guard for public runtime operations. */
type GuardDependencies = {
  atomic: <T>(operation: () => Promise<T>) => Promise<T>;
  assertExecution: () => void;
  assertMembership: () => Promise<unknown>;
};
export class RuntimeGuard {
  private readonly dependencies: GuardDependencies;
  constructor(dependencies: GuardDependencies) {
    this.dependencies = dependencies;
  }
  run<T>(operation: () => Promise<T>, mode: 'execute' | 'read' | 'pause' = 'execute'): Promise<T> {
    return this.dependencies.atomic(async () => {
      if (mode === 'execute') this.dependencies.assertExecution();
      if (mode !== 'pause') await this.dependencies.assertMembership();
      const result = await operation();
      if (mode !== 'pause') await this.dependencies.assertMembership();
      return result;
    });
  }
}
