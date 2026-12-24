import { lazy, Suspense } from 'react';
import { EditorWorkspaceView } from './editor/EditorWorkspaceView';
import { useEditorController, type EditorProps } from './editor/useEditorController';
import { getUiMode } from './handheld/uiMode';

const HandheldWorkspace = lazy(() => import('./handheld/HandheldWorkspace').then((module) => ({ default: module.HandheldWorkspace })));

export default function Editor(props: EditorProps) {
  const workspace = useEditorController(props);
  if (getUiMode() === 'handheld') return <Suspense fallback={null}><HandheldWorkspace {...workspace} /></Suspense>;
  return <EditorWorkspaceView {...workspace} />;
}
