import {
  audioProcessKey,
  audioRuleCoversApp,
  audioSubKeyApp,
  audioSubProcessKey,
  closedAudioApps,
  type AudioCaptureChoice,
} from '../../core/media/audio_filter_presets.ts';
import { t } from '../../i18n/index.ts';
import { useState, useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { stateStore } from '../../core/state_store';
import { ProcessItem, SubProcessItem } from '../../core/types';
import { showToast } from '../useToast';

export function getPidsForProcess(item: ProcessItem): number[] {
  const pids = new Set<number>();
  if (item.sub_processes && item.sub_processes.length > 0) {
    for (const sub of item.sub_processes) {
      if (typeof sub.pid === 'number' && sub.pid > 0) pids.add(sub.pid);
    }
  }
  if (typeof item.pid === 'number' && item.pid > 0) {
    pids.add(item.pid);
  }
  return Array.from(pids);
}

export function useAudioFilter() {
  const [selectedFilterMode, setSelectedFilterMode] = useState<'exclude' | 'include'>(
    () => stateStore.selectedFilterMode,
  );
  const [isFullAudio, setIsFullAudio] = useState<boolean>(() => stateStore.isAudioFilterFullAudio);
  const [isAllMuted, setIsAllMuted] = useState(
    () =>
      !stateStore.isAudioFilterFullAudio &&
      stateStore.selectedFilterMode === 'include' &&
      stateStore.includeProcessNames.size === 0 &&
      stateStore.includePids.size === 0 &&
      stateStore.includeSubProcessKeys.size === 0,
  );
  const [processes, setProcesses] = useState<ProcessItem[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [searchText, setSearchText] = useState<string>('');

  // Local draft selections initialized from persistent stateStore
  const [draftExcludeNames, setDraftExcludeNames] = useState<Set<string>>(
    () => new Set(Array.from(stateStore.excludeProcessNames, audioProcessKey)),
  );
  const [draftIncludeNames, setDraftIncludeNames] = useState<Set<string>>(
    () => new Set(Array.from(stateStore.includeProcessNames, audioProcessKey)),
  );
  const [draftExcludePids, setDraftExcludePids] = useState<Set<number>>(() => new Set(stateStore.excludePids));
  const [draftIncludePids, setDraftIncludePids] = useState<Set<number>>(() => new Set(stateStore.includePids));
  const [draftExcludeSubKeys, setDraftExcludeSubKeys] = useState<Set<string>>(
    () => new Set(stateStore.excludeSubProcessKeys),
  );
  const [draftIncludeSubKeys, setDraftIncludeSubKeys] = useState<Set<string>>(
    () => new Set(stateStore.includeSubProcessKeys),
  );

  // Freeze the opening selection/order so controls never move beneath the pointer.
  const openingSelection = useRef(
    new Set([
      ...Array.from(
        stateStore.selectedFilterMode === 'exclude' ? stateStore.excludeProcessNames : stateStore.includeProcessNames,
        audioProcessKey,
      ),
      ...Array.from(
        stateStore.selectedFilterMode === 'exclude'
          ? stateStore.excludeSubProcessKeys
          : stateStore.includeSubProcessKeys,
        audioSubKeyApp,
      ),
    ]),
  );
  const processOrder = useRef<Map<string, number> | null>(null);
  const draftExcludeNamesRef = useRef(draftExcludeNames);
  draftExcludeNamesRef.current = draftExcludeNames;
  const draftIncludeNamesRef = useRef(draftIncludeNames);
  draftIncludeNamesRef.current = draftIncludeNames;
  const draftExcludePidsRef = useRef(draftExcludePids);
  draftExcludePidsRef.current = draftExcludePids;
  const draftIncludePidsRef = useRef(draftIncludePids);
  draftIncludePidsRef.current = draftIncludePids;
  const draftExcludeSubKeysRef = useRef(draftExcludeSubKeys);
  draftExcludeSubKeysRef.current = draftExcludeSubKeys;
  const draftIncludeSubKeysRef = useRef(draftIncludeSubKeys);
  draftIncludeSubKeysRef.current = draftIncludeSubKeys;

  const loadProcesses = useCallback(async () => {
    setIsLoading(true);
    try {
      const items = await invoke<ProcessItem[]>('list_audio_processes');
      if (!processOrder.current) {
        const initial = [...items].sort(
          (a, b) =>
            Number(openingSelection.current.has(audioProcessKey(b.name))) -
            Number(openingSelection.current.has(audioProcessKey(a.name))),
        );
        processOrder.current = new Map(initial.map((item, index) => [audioProcessKey(item.name), index]));
      }
      const order = processOrder.current;
      const ordered = [...items].sort(
        (a, b) =>
          (order.get(audioProcessKey(a.name)) ?? Number.MAX_SAFE_INTEGER) -
          (order.get(audioProcessKey(b.name)) ?? Number.MAX_SAFE_INTEGER),
      );
      ordered.forEach((item) => {
        const key = audioProcessKey(item.name);
        if (!order.has(key)) order.set(key, order.size);
      });
      setProcesses(ordered);

      const exNames = draftExcludeNamesRef.current;
      const inNames = draftIncludeNamesRef.current;
      // PIDs are reused by Windows, so one only counts while its app is still in the filter.
      const exApps = new Set(Array.from(draftExcludeSubKeysRef.current, audioSubKeyApp));
      const inApps = new Set(Array.from(draftIncludeSubKeysRef.current, audioSubKeyApp));
      const exPids = new Set<number>();
      const inPids = new Set<number>();

      items.forEach((p) => {
        const nameLower = audioProcessKey(p.name);
        const pids = getPidsForProcess(p);
        const subList = p.sub_processes || [];
        const ruleCoversApp = audioRuleCoversApp(
          p.name,
          subList.map((sub) => sub.role),
          draftExcludeSubKeysRef.current,
        );

        if (exNames.has(nameLower) || ruleCoversApp) {
          pids.forEach((pid) => exPids.add(pid));
        } else {
          subList.forEach((sub) => {
            const subKey = audioSubProcessKey(p.name, sub);
            if (
              draftExcludeSubKeysRef.current.has(subKey) ||
              (exApps.has(nameLower) && draftExcludePidsRef.current.has(sub.pid))
            ) {
              exPids.add(sub.pid);
            }
          });
          if (subList.length === 0) {
            pids.forEach((pid) => {
              if (exApps.has(nameLower) && draftExcludePidsRef.current.has(pid)) exPids.add(pid);
            });
          }
        }

        if (inNames.has(nameLower)) {
          pids.forEach((pid) => inPids.add(pid));
        } else {
          subList.forEach((sub) => {
            const subKey = audioSubProcessKey(p.name, sub);
            if (
              draftIncludeSubKeysRef.current.has(subKey) ||
              (inApps.has(nameLower) && draftIncludePidsRef.current.has(sub.pid))
            ) {
              inPids.add(sub.pid);
            }
          });
          if (subList.length === 0) {
            pids.forEach((pid) => {
              if (inApps.has(nameLower) && draftIncludePidsRef.current.has(pid)) inPids.add(pid);
            });
          }
        }
      });

      setDraftExcludePids(exPids);
      setDraftIncludePids(inPids);
    } catch (err) {
      console.error('Failed to list processes:', err);
      showToast(t('message.67523526cb3c'), 3500, 'error');
    } finally {
      setIsLoading(false);
    }
  }, []);

  const setCaptureChoice = useCallback((choice: AudioCaptureChoice) => {
    setIsFullAudio(choice === 'full');
    setIsAllMuted(choice === 'none');
    if (choice === 'include' || choice === 'exclude') setSelectedFilterMode(choice);
  }, []);

  const setFilterMode = useCallback((mode: 'exclude' | 'include') => {
    setSelectedFilterMode(mode);
    setIsAllMuted(false);
  }, []);

  const setFullAudioMode = useCallback((enabled: boolean) => {
    setIsFullAudio(enabled);
    setIsAllMuted(false);
  }, []);

  const toggleProcess = useCallback(
    (item: ProcessItem, checked: boolean) => {
      const nameLower = audioProcessKey(item.name);
      const targetPids = new Set<number>();
      processes.forEach((p) => {
        if (audioProcessKey(p.name) === nameLower) {
          getPidsForProcess(p).forEach((pid) => targetPids.add(pid));
        }
      });
      if (targetPids.size === 0) {
        getPidsForProcess(item).forEach((pid) => targetPids.add(pid));
      }

      if (selectedFilterMode === 'exclude') {
        setDraftExcludeNames((prev) => {
          const next = new Set(prev);
          if (checked) next.add(nameLower);
          else next.delete(nameLower);
          return next;
        });
        setDraftExcludePids((prev) => {
          const next = new Set(prev);
          targetPids.forEach((pid) => {
            if (checked) next.add(pid);
            else next.delete(pid);
          });
          return next;
        });
        setDraftExcludeSubKeys((prev) => {
          const next = new Set(prev);
          const prefix = `${nameLower}:`;
          for (const key of prev) {
            if (key.startsWith(prefix)) next.delete(key);
          }
          return next;
        });
      } else {
        setDraftIncludeNames((prev) => {
          const next = new Set(prev);
          if (checked) next.add(nameLower);
          else next.delete(nameLower);
          return next;
        });
        setDraftIncludePids((prev) => {
          const next = new Set(prev);
          targetPids.forEach((pid) => {
            if (checked) next.add(pid);
            else next.delete(pid);
          });
          return next;
        });
        setDraftIncludeSubKeys((prev) => {
          const next = new Set(prev);
          const prefix = `${nameLower}:`;
          for (const key of prev) {
            if (key.startsWith(prefix)) next.delete(key);
          }
          return next;
        });
      }
    },
    [selectedFilterMode, processes],
  );

  const toggleSubProcess = useCallback(
    (item: ProcessItem, target: number | SubProcessItem, checked: boolean) => {
      const pid = typeof target === 'number' ? target : target.pid;
      const subProcesses =
        item.sub_processes && item.sub_processes.length > 0
          ? item.sub_processes
          : [{ pid: item.pid, window_title: item.window_title, has_audio: false, is_root: true }];
      const sub =
        typeof target === 'number'
          ? subProcesses.find((s) => s.pid === target) || { pid: target, is_root: target === item.pid }
          : target;
      const subKey = audioSubProcessKey(item.name, sub);
      const nameLower = audioProcessKey(item.name);

      const allPids = new Set<number>();
      processes.forEach((p) => {
        if (audioProcessKey(p.name) === nameLower) {
          getPidsForProcess(p).forEach((pId) => allPids.add(pId));
        }
      });
      if (allPids.size === 0) {
        getPidsForProcess(item).forEach((pId) => allPids.add(pId));
      }
      const allPidsArray = Array.from(allPids);
      // Leaving a whole-app selection keeps its other processes selected by their own keys.
      const keepSiblings = (keys: Set<string>, wholeApp: boolean) => {
        if (!wholeApp) return;
        for (const sibling of subProcesses) {
          const siblingKey = audioSubProcessKey(item.name, sibling);
          if (sibling.pid !== pid && siblingKey !== subKey) keys.add(siblingKey);
        }
      };

      if (selectedFilterMode === 'exclude') {
        setDraftExcludeSubKeys((prev) => {
          const next = new Set(prev);
          if (checked) {
            next.add(subKey);
            // If checking a non-root subprocess, automatically decouple the root process so
            // the root parent doesn't silence all child processes (e.g. video audio).
            if (!sub.is_root) {
              const rootSub = subProcesses.find((s) => s.is_root);
              if (rootSub) {
                next.delete(audioSubProcessKey(item.name, rootSub));
              }
            }
          } else {
            keepSiblings(next, draftExcludeNames.has(nameLower));
            next.delete(subKey);
          }
          return next;
        });

        setDraftExcludePids((prev) => {
          const next = new Set(prev);
          if (checked) {
            next.add(pid);
            if (!sub.is_root) {
              const rootSub = subProcesses.find((s) => s.is_root);
              if (rootSub) {
                next.delete(rootSub.pid);
              }
            }
          } else {
            next.delete(pid);
          }

          const allSelected = allPidsArray.length > 0 && allPidsArray.every((p) => next.has(p));
          setDraftExcludeNames((prevNames) => {
            const nextNames = new Set(prevNames);
            if (allSelected) {
              nextNames.add(nameLower);
            } else {
              nextNames.delete(nameLower);
            }
            return nextNames;
          });

          return next;
        });
      } else {
        setDraftIncludeSubKeys((prev) => {
          const next = new Set(prev);
          if (checked) next.add(subKey);
          else {
            keepSiblings(next, draftIncludeNames.has(nameLower));
            next.delete(subKey);
          }
          return next;
        });

        setDraftIncludePids((prev) => {
          const next = new Set(prev);
          if (checked) next.add(pid);
          else next.delete(pid);

          const allSelected = allPidsArray.length > 0 && allPidsArray.every((p) => next.has(p));
          setDraftIncludeNames((prevNames) => {
            const nextNames = new Set(prevNames);
            if (allSelected) {
              nextNames.add(nameLower);
            } else {
              nextNames.delete(nameLower);
            }
            return nextNames;
          });

          return next;
        });
      }
    },
    [selectedFilterMode, processes, draftExcludeNames, draftIncludeNames],
  );

  const getProcessSelectionState = useCallback(
    (item: ProcessItem): 'all' | 'none' | 'partial' => {
      const nameLower = audioProcessKey(item.name);
      const allPids = new Set<number>();
      processes.forEach((p) => {
        if (audioProcessKey(p.name) === nameLower) {
          getPidsForProcess(p).forEach((pId) => allPids.add(pId));
        }
      });
      if (allPids.size === 0) {
        getPidsForProcess(item).forEach((pId) => allPids.add(pId));
      }

      const selectedPidsSet = selectedFilterMode === 'exclude' ? draftExcludePids : draftIncludePids;
      const selectedNamesSet = selectedFilterMode === 'exclude' ? draftExcludeNames : draftIncludeNames;
      const selectedSubKeysSet = selectedFilterMode === 'exclude' ? draftExcludeSubKeys : draftIncludeSubKeys;

      if (selectedNamesSet.has(nameLower)) {
        return 'all';
      }

      if (allPids.size === 0) {
        return 'none';
      }

      let selectedCount = 0;
      for (const p of allPids) {
        if (selectedPidsSet.has(p)) selectedCount++;
      }

      const subList = item.sub_processes || [];
      const hasSubKeyMatch = subList.some((s) => selectedSubKeysSet.has(audioSubProcessKey(item.name, s)));

      if (selectedCount === 0 && !hasSubKeyMatch) {
        return 'none';
      }
      if (selectedCount === allPids.size && allPids.size > 0) {
        return 'all';
      }
      return 'partial';
    },
    [
      selectedFilterMode,
      draftExcludePids,
      draftIncludePids,
      draftExcludeNames,
      draftIncludeNames,
      draftExcludeSubKeys,
      draftIncludeSubKeys,
      processes,
    ],
  );

  const selectSingleProcess = useCallback(
    (item: ProcessItem) => {
      const nameLower = audioProcessKey(item.name);
      const targetPids = new Set<number>();
      processes.forEach((p) => {
        if (audioProcessKey(p.name) === nameLower) {
          getPidsForProcess(p).forEach((pid) => targetPids.add(pid));
        }
      });
      if (targetPids.size === 0) {
        getPidsForProcess(item).forEach((pid) => targetPids.add(pid));
      }

      if (selectedFilterMode === 'exclude') {
        setDraftExcludeNames(new Set([nameLower]));
        setDraftExcludePids(targetPids);
        setDraftExcludeSubKeys(new Set());
      } else {
        setDraftIncludeNames(new Set([nameLower]));
        setDraftIncludePids(targetPids);
        setDraftIncludeSubKeys(new Set());
      }
    },
    [selectedFilterMode, processes],
  );

  const clearSelection = useCallback(() => {
    if (selectedFilterMode === 'exclude') {
      setDraftExcludeNames(new Set());
      setDraftExcludePids(new Set());
      setDraftExcludeSubKeys(new Set());
    } else {
      setDraftIncludeNames(new Set());
      setDraftIncludePids(new Set());
      setDraftIncludeSubKeys(new Set());
    }
  }, [selectedFilterMode]);

  /** Drops every saved rule of an app that is no longer running. */
  const removeClosedApp = useCallback(
    (app: string) => {
      const withoutName = (names: Set<string>) => new Set([...names].filter((name) => audioProcessKey(name) !== app));
      const withoutKeys = (keys: Set<string>) => new Set([...keys].filter((key) => audioSubKeyApp(key) !== app));
      if (selectedFilterMode === 'exclude') {
        setDraftExcludeNames(withoutName);
        setDraftExcludeSubKeys(withoutKeys);
      } else {
        setDraftIncludeNames(withoutName);
        setDraftIncludeSubKeys(withoutKeys);
      }
    },
    [selectedFilterMode],
  );

  const selectVoiceApps = useCallback(() => {
    const nextNames = new Set<string>();
    const nextPids = new Set<number>();

    processes.forEach((p) => {
      if (p.is_likely_chat_or_voice) {
        nextNames.add(audioProcessKey(p.name));
        getPidsForProcess(p).forEach((pid) => nextPids.add(pid));
      }
    });

    if (selectedFilterMode === 'exclude') {
      setDraftExcludeNames(nextNames);
      setDraftExcludePids(nextPids);
      setDraftExcludeSubKeys(new Set());
    } else {
      setDraftIncludeNames(nextNames);
      setDraftIncludePids(nextPids);
      setDraftIncludeSubKeys(new Set());
    }
  }, [processes, selectedFilterMode]);

  const selectedNames = selectedFilterMode === 'exclude' ? draftExcludeNames : draftIncludeNames;
  const selectedPids = selectedFilterMode === 'exclude' ? draftExcludePids : draftIncludePids;
  const selectedSubKeys = selectedFilterMode === 'exclude' ? draftExcludeSubKeys : draftIncludeSubKeys;

  // Without a process list, every saved app would look closed.
  const closedApps = processes.length
    ? closedAudioApps(selectedNames, selectedSubKeys, new Set(processes.map((p) => audioProcessKey(p.name))))
    : [];
  const selectedCount = processes.length
    ? processes.filter((p) => getProcessSelectionState(p) !== 'none').length + closedApps.length
    : new Set([...selectedNames, ...Array.from(selectedSubKeys, audioSubKeyApp)]).size;

  const applyFilters = useCallback(async () => {
    const effectiveMode = isAllMuted ? 'include' : selectedFilterMode;
    const effectiveIncludeNames = isAllMuted ? new Set<string>() : draftIncludeNames;
    const effectiveIncludePids = isAllMuted ? new Set<number>() : draftIncludePids;
    const effectiveSubKeys = isAllMuted
      ? new Set<string>()
      : effectiveMode === 'exclude'
        ? draftExcludeSubKeys
        : draftIncludeSubKeys;
    // 1. Commit draft state to persistent store and localStorage
    stateStore.set((s) => {
      s.isAudioFilterFullAudio = isFullAudio;
      s.selectedFilterMode = effectiveMode;
      s.excludeProcessNames = new Set(draftExcludeNames);
      s.includeProcessNames = new Set(effectiveIncludeNames);
      s.excludePids = new Set(draftExcludePids);
      s.includePids = new Set(effectiveIncludePids);
      s.excludeSubProcessKeys = new Set(draftExcludeSubKeys);
      s.includeSubProcessKeys = new Set(effectiveSubKeys);
      s.saveAudioFilterPresets();
    });

    const pidsArray = Array.from(effectiveMode === 'exclude' ? draftExcludePids : effectiveIncludePids);
    const namesArray = Array.from(effectiveMode === 'exclude' ? draftExcludeNames : effectiveIncludeNames);
    const subKeysArray = Array.from(effectiveSubKeys);
    const count = selectedCount;

    let successMsg = '';
    if (isFullAudio) {
      successMsg = t('message.bd5c0e60c469');
    } else if (effectiveMode === 'exclude') {
      successMsg = count === 0 ? t('message.0fab559c6e07') : t('message.d192e7d09169', { v0: count });
    } else {
      successMsg = count === 0 ? t('message.37b4e4fade16') : t('message.8a536acf951b', { v0: count });
    }

    // 2. Only dispatch updated config to backend audio capture engine IF actively sharing screen.
    // If not streaming, presets are saved in store and will be activated when screen sharing begins.
    if (!stateStore.isSharingScreen) {
      showToast(successMsg);
      return true;
    }

    if (isFullAudio) {
      try {
        await invoke('start_audio_capture', {
          config: {
            mode: 'full',
            target_pids: [],
            target_names: [],
            sample_rate: 48000,
          },
        });
        showToast(successMsg);
        return true;
      } catch (err) {
        console.error('Error applying audio filter:', err);
        showToast(t('message.e6c4f27405a7'), 3500, 'error');
        return false;
      }
    }

    try {
      await invoke('start_audio_capture', {
        config: {
          mode: effectiveMode,
          target_pids: pidsArray,
          target_names: namesArray,
          target_sub_keys: subKeysArray,
          sample_rate: 48000,
        },
      });
      showToast(successMsg);
      return true;
    } catch (err) {
      console.error('Error applying audio filter:', err);
      showToast(t('message.e6c4f27405a7'), 3500, 'error');
      return false;
    }
  }, [
    isAllMuted,
    isFullAudio,
    selectedFilterMode,
    draftExcludeNames,
    draftIncludeNames,
    draftExcludePids,
    draftIncludePids,
    draftExcludeSubKeys,
    draftIncludeSubKeys,
    selectedCount,
  ]);

  const filteredProcesses = processes.filter((p) => {
    if (!searchText) return true;
    const lower = searchText.toLowerCase();
    if (
      p.name.toLowerCase().includes(lower) ||
      (p.window_title && p.window_title.toLowerCase().includes(lower)) ||
      p.pid.toString().includes(lower)
    ) {
      return true;
    }
    if (p.sub_processes) {
      return p.sub_processes.some(
        (sub) =>
          sub.pid.toString().includes(lower) || (sub.window_title && sub.window_title.toLowerCase().includes(lower)),
      );
    }
    return false;
  });

  const search = searchText.toLowerCase();

  return {
    captureChoice: (isFullAudio ? 'full' : isAllMuted ? 'none' : selectedFilterMode) as AudioCaptureChoice,
    setCaptureChoice,
    processes: filteredProcesses,
    rawProcessCount: processes.length,
    isLoading,
    searchText,
    setSearchText,
    isFullAudio,
    setFullAudioMode,
    selectedFilterMode,
    setFilterMode,
    selectedPids,
    selectedNames,
    selectedSubKeys,
    selectedCount,
    closedApps: closedApps.filter((app) => app.includes(search)),
    removeClosedApp,
    toggleProcess,
    toggleSubProcess,
    getProcessSelectionState,
    selectSingleProcess,
    selectVoiceApps,
    clearSelection,
    loadProcesses,
    applyFilters,
  };
}
