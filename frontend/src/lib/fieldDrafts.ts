import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';

type Commit = () => void;
type Register = (commit: Commit) => () => void;

const DraftContext = createContext<Register | null>(null);
export const FieldDrafts = DraftContext.Provider;

/** Track only controls whose raw text differs from the committed value.
 * Other pages can still use the controls with ordinary commit-on-blur behavior. */
export function useFieldDrafts() {
  const commits = useRef(new Set<Commit>());
  const [pending, setPending] = useState(false);
  const register = useCallback<Register>((commit) => {
    commits.current.add(commit);
    setPending(true);
    return () => {
      commits.current.delete(commit);
      setPending(commits.current.size > 0);
    };
  }, []);
  const flush = useCallback(() => {
    for (const commit of Array.from(commits.current)) commit();
  }, []);
  return { register, pending, flush };
}

export function useFieldDraft(changed: boolean, commit: Commit) {
  const register = useContext(DraftContext);
  const latest = useRef(commit);
  useLayoutEffect(() => {
    latest.current = commit;
  }, [commit]);
  useLayoutEffect(() => {
    if (changed && register) return register(() => latest.current());
  }, [changed, register]);
}
