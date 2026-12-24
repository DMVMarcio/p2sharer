import { logDiagnostic } from '../core/logger.ts';
import { t } from '../i18n/index.ts';
import { getRoomApp, isRoomAppKind } from './registry.ts';
import type { RoomAppModel } from './models.ts';
import type { AppWireEvent, RoomAppInstance } from './types.ts';

type Sender = (event: AppWireEvent, target?: string) => unknown;
type Listener = () => void;
type LifecycleListener = (action: 'start' | 'stop', instance: RoomAppInstance) => void;
const MAX_INSTANCES = 24;

function validInstance(value: unknown): value is RoomAppInstance {
  if (!value || typeof value !== 'object') return false;
  const item = value as RoomAppInstance;
  return (
    typeof item.id === 'string' &&
    /^[a-f0-9-]{36}$/.test(item.id) &&
    isRoomAppKind(item.kind) &&
    typeof item.createdBy === 'string' &&
    item.createdBy.length <= 100 &&
    Number.isFinite(item.createdAt) &&
    item.personal === undefined
  );
}

export class RoomAppsService {
  private instances = new Map<string, RoomAppInstance>();
  private models = new Map<string, RoomAppModel>();
  private participants = new Map<string, Set<string>>();
  private closed = new Set<string>();
  private listeners = new Set<Listener>();
  private sender: Sender | null = null;
  private onLocalLifecycle: LifecycleListener | null = null;
  private onLifecycle: LifecycleListener | null = null;
  private localActor = '';
  private rtcConfiguration?: () => RTCConfiguration;
  private canModerate: (actor: string) => boolean = () => false;
  private preserveOnOwnerLeave = false;
  private joining = new Map<string, Promise<void>>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private notify(): void {
    this.listeners.forEach((listener) => listener());
  }
  private dispatch(event: AppWireEvent, target?: string): void {
    void Promise.resolve(this.sender?.(event, target)).catch((error) => console.warn('[Apps] Send failed:', error));
  }
  getInstances(): RoomAppInstance[] {
    return [...this.instances.values()].sort((a, b) => a.createdAt - b.createdAt);
  }
  getJoinedInstances(): RoomAppInstance[] {
    return this.getInstances().filter((instance) => this.isJoined(instance.id));
  }
  getInstance(id: string): RoomAppInstance | undefined {
    return this.instances.get(id);
  }
  getModel<T extends RoomAppModel>(id: string): T | undefined {
    return this.models.get(id) as T | undefined;
  }
  getLocalActor(): string {
    return this.localActor;
  }
  getParticipants(id: string): string[] {
    return [...(this.participants.get(id) || [])];
  }
  isJoined(id: string): boolean {
    return Boolean(this.localActor && this.participants.get(id)?.has(this.localActor));
  }
  canStop(id: string, actor = this.localActor): boolean {
    const instance = this.instances.get(id);
    return Boolean(
      instance && actor && (instance.createdBy === actor || (!instance.personal && this.canModerate(actor))),
    );
  }

  private sendInstanceEvent(id: string, event: AppWireEvent, target?: string): void {
    if (this.instances.has(id) && !this.instances.get(id)?.personal) this.dispatch(event, target);
  }

  // Trusted device-local bootstrap for detached windows, never for room packets.
  initializeLocalView(instance: RoomAppInstance): void {
    this.addInstance(instance, true);
  }
  notifyLocalView(): void {
    this.notify();
  }

  // A detached WebView mirrors the model; the main window remains the room transport owner.
  applyLocalView(id: string, snapshot: unknown, participants: string[], receivedAt?: number): void {
    const model = this.models.get(id);
    if (model?.applyLocalSnapshot) {
      model.setParticipants?.(participants);
      model.applyLocalSnapshot(snapshot);
    } else model?.apply(snapshot, this.localActor, true, receivedAt);
    this.participants.set(id, new Set(participants));
    this.notify();
  }

  publishLocalView(id: string, payload: unknown): void {
    if (!this.sender || !this.isJoined(id)) return;
    const model = this.models.get(id);
    if (model?.applyLocalUpdate) {
      void model.applyLocalUpdate(payload).catch(console.warn);
      return;
    }
    model?.apply(payload, this.localActor, false);
    this.sendInstanceEvent(id, { kind: 'data', id, payload });
    this.notify();
  }

  join(id: string): Promise<void> {
    if (!this.sender || !this.instances.has(id) || this.isJoined(id)) return Promise.resolve();
    const pending = this.joining.get(id);
    if (pending) return pending;
    const model = this.models.get(id);
    const actor = this.localActor;
    const finish = () => {
      if (this.models.get(id) !== model || this.localActor !== actor || !this.sender) return;
      this.setPresence(id, actor, true);
      this.sendInstanceEvent(id, { kind: 'presence', id, joined: true });
    };
    if (!model?.prepareJoin) {
      finish();
      return Promise.resolve();
    }
    const operation = model
      .prepareJoin()
      .then(finish)
      .finally(() => {
        if (this.joining.get(id) === operation) this.joining.delete(id);
      });
    this.joining.set(id, operation);
    return operation;
  }

  leave(id: string): void {
    if (!this.sender || !this.isJoined(id)) return;
    if (this.instances.get(id)?.personal) {
      this.stop(id);
      return;
    }
    this.setPresence(id, this.localActor, false);
    this.sendInstanceEvent(id, { kind: 'presence', id, joined: false });
  }

  setPreserveOnOwnerLeave(enabled: boolean): void {
    this.preserveOnOwnerLeave = enabled;
  }

  exportPersistentState(): { instances: RoomAppInstance[]; snapshots: Record<string, unknown> } {
    const instances = this.getInstances().filter((instance) => !instance.personal);
    const snapshots: Record<string, unknown> = {};
    for (const instance of instances) {
      const model = this.models.get(instance.id);
      if (model) {
        try {
          snapshots[instance.id] = model.snapshot();
        } catch {
          // ignore non-serializable snapshots
        }
      }
    }
    return { instances, snapshots };
  }

  hydratePersistentState(rawInstances: unknown[], snapshots: Record<string, unknown>): void {
    if (!this.sender || !Array.isArray(rawInstances)) return;
    for (const candidate of rawInstances) {
      if (validInstance(candidate) && !this.instances.has(candidate.id)) {
        this.addInstance(candidate);
      }
    }
    if (snapshots && typeof snapshots === 'object') {
      for (const [id, payload] of Object.entries(snapshots)) {
        if (this.instances.get(id)?.personal) continue;
        try {
          this.models.get(id)?.apply(payload, this.localActor, true);
        } catch {
          // ignore incompatible snapshot
        }
      }
    }
  }

  forgetPeer(actor: string): void {
    for (const id of this.participants.keys()) this.setPresence(id, actor, false);
    for (const instance of this.getInstances()) {
      if (!instance.personal && instance.createdBy === actor) {
        if (this.preserveOnOwnerLeave) {
          const remaining = [...(this.participants.get(instance.id) ?? [])].filter((p) => p !== actor).sort();
          const nextOwner = remaining[0] ?? this.localActor;
          if (nextOwner) {
            this.instances.set(instance.id, { ...instance, createdBy: nextOwner });
          }
        } else {
          this.removeInstance(instance.id);
          this.onLifecycle?.('stop', instance);
        }
      }
    }
    this.notify();
  }

  private setPresence(id: string, actor: string, joined: boolean): void {
    if (!this.instances.has(id) || !actor || actor.length > 100) return;
    const members = this.participants.get(id) || new Set<string>();
    if (joined) members.add(actor);
    else members.delete(actor);
    this.participants.set(id, members);
    this.models.get(id)?.setParticipants?.([...members]);
    this.notify();
  }

  attach(
    sender: Sender,
    localActor: string,
    onLocalLifecycle?: LifecycleListener,
    onLifecycle?: LifecycleListener,
    rtcConfiguration?: () => RTCConfiguration,
    canModerate?: (actor: string) => boolean,
  ): void {
    this.reset();
    this.sender = sender;
    this.localActor = localActor;
    this.rtcConfiguration = rtcConfiguration;
    this.canModerate = canModerate ?? (() => false);
    this.onLocalLifecycle = onLocalLifecycle || null;
    this.onLifecycle = onLifecycle || null;
  }

  reset(): void {
    this.sender = null;
    this.rtcConfiguration = undefined;
    this.canModerate = () => false;
    this.preserveOnOwnerLeave = false;
    this.joining.clear();
    this.onLocalLifecycle = null;
    this.onLifecycle = null;
    this.instances.clear();
    this.participants.clear();
    this.closed.clear();
    this.models.forEach((model) => model.destroy());
    this.models.clear();
    this.notify();
  }

  start(kind: string, personal = false): string {
    if (!this.sender || !getRoomApp(kind) || this.instances.size >= MAX_INSTANCES)
      throw new Error(t('message.dfcbf99bbaae'));
    const instance: RoomAppInstance = {
      id: crypto.randomUUID(),
      kind,
      createdBy: this.localActor,
      createdAt: Date.now(),
      ...(personal ? { personal: true } : {}),
    };
    this.addInstance(instance);
    if (personal) this.setPresence(instance.id, this.localActor, true);
    else {
      this.dispatch({ kind: 'start', instance });
      this.onLocalLifecycle?.('start', instance);
      this.onLifecycle?.('start', instance);
    }
    return instance.id;
  }

  stop(id: string): void {
    const instance = this.instances.get(id);
    if (!instance || !this.sender || !this.canStop(id)) return;
    this.removeInstance(id);
    if (!instance.personal) {
      this.dispatch({ kind: 'stop', id });
      this.onLocalLifecycle?.('stop', instance);
      this.onLifecycle?.('stop', instance);
    }
  }

  private addInstance(instance: RoomAppInstance, localView = false): boolean {
    if (this.closed.has(instance.id) || this.instances.has(instance.id) || this.instances.size >= MAX_INSTANCES)
      return false;
    const definition = getRoomApp(instance.kind);
    if (!definition) return false;
    const model = definition.createModel({
      localView,
      instanceId: instance.id,
      createdBy: instance.createdBy,
      rtcConfiguration: this.rtcConfiguration,
      localActor: this.localActor,
      send: async (payload, target) => {
        if (!this.isJoined(instance.id) || !this.participants.get(instance.id)?.has(target) || instance.personal)
          throw new Error('Activity participant unavailable');
        await this.sender?.({ kind: 'data', id: instance.id, payload }, target);
      },
      emit: (payload) => {
        const event: AppWireEvent = { kind: 'data', id: instance.id, payload };
        if (localView) this.dispatch(event);
        else this.sendInstanceEvent(instance.id, event);
      },
      changed: () => this.notify(),
    });
    this.instances.set(instance.id, instance);
    this.models.set(instance.id, model);
    logDiagnostic('INFO', 'apps', 'App added to the room', {
      kind: instance.kind,
      own: instance.createdBy === this.localActor,
      personal: Boolean(instance.personal),
      open: this.instances.size,
    });
    this.notify();
    return true;
  }

  private removeInstance(id: string): void {
    const kind = this.instances.get(id)?.kind;
    if (kind) logDiagnostic('INFO', 'apps', 'App removed from the room', { kind, open: this.instances.size - 1 });
    if (!this.instances.get(id)?.personal) this.closed.add(id);
    this.instances.delete(id);
    this.participants.delete(id);
    this.models.get(id)?.destroy();
    this.models.delete(id);
    this.notify();
  }

  requestSync(target?: string): void {
    this.dispatch({ kind: 'sync-request' }, target);
  }
  sendSync(target: string): void {
    if (!this.sender) return;
    this.dispatch(
      {
        kind: 'sync',
        instances: this.getInstances().filter((instance) => !instance.personal),
        snapshots: {},
        closed: [...this.closed].slice(-100),
      },
      target,
    );
    for (const [id, model] of this.models) {
      const instance = this.instances.get(id);
      if (instance && !instance.personal)
        this.dispatch(
          { kind: 'sync', instances: [instance], snapshots: { [id]: model.snapshot() }, closed: [] },
          target,
        );
    }
    for (const id of this.instances.keys())
      if (this.isJoined(id)) this.sendInstanceEvent(id, { kind: 'presence', id, joined: true }, target);
  }

  receive(event: unknown, actor: string): void {
    if (!event || typeof event !== 'object' || !this.sender) return;
    const data = event as AppWireEvent;
    if ('id' in data && this.instances.get(data.id)?.personal) return;
    if (data.kind === 'sync-request') {
      this.sendSync(actor);
      return;
    }
    if (data.kind === 'start') {
      if (validInstance(data.instance) && data.instance.createdBy === actor && this.addInstance(data.instance))
        this.onLifecycle?.('start', data.instance);
      return;
    }
    if (data.kind === 'stop') {
      const instance = typeof data.id === 'string' ? this.instances.get(data.id) : undefined;
      if (instance && this.canStop(instance.id, actor)) {
        this.removeInstance(instance.id);
        this.onLifecycle?.('stop', instance);
      }
      return;
    }
    if (data.kind === 'data') {
      if (typeof data.id === 'string') {
        try {
          this.models.get(data.id)?.apply(data.payload, actor, false);
        } catch (error) {
          console.warn('[Apps] Invalid app update:', error);
        }
      }
      return;
    }
    if (data.kind === 'presence') {
      if (typeof data.id === 'string' && typeof data.joined === 'boolean')
        this.setPresence(data.id, actor, data.joined);
      return;
    }
    if (
      data.kind === 'sync' &&
      Array.isArray(data.instances) &&
      data.instances.length <= MAX_INSTANCES &&
      Array.isArray(data.closed) &&
      data.closed.length <= 100 &&
      data.snapshots &&
      typeof data.snapshots === 'object'
    ) {
      for (const id of data.closed)
        if (
          typeof id === 'string' &&
          /^[a-f0-9-]{36}$/.test(id) &&
          !this.instances.get(id)?.personal &&
          this.canStop(id, actor)
        )
          this.removeInstance(id);
      for (const instance of data.instances) if (validInstance(instance)) this.addInstance(instance);
      for (const [id, payload] of Object.entries(data.snapshots)) {
        if (this.instances.get(id)?.personal) continue;
        try {
          this.models.get(id)?.apply(payload, actor, true);
        } catch (error) {
          console.warn('[Apps] Invalid app snapshot:', error);
        }
      }
    }
  }
}

export const roomAppsService = new RoomAppsService();
