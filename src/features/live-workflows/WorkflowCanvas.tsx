import {
  Background, Controls, Handle, Position, ReactFlow, ReactFlowProvider,
  addEdge, useEdgesState, useNodesState, useReactFlow,
  type Connection, type Edge, type Node, type NodeProps, type XYPosition,
} from '@xyflow/react';
import { Activity, Bell, Camera, Plus, Sparkles, Workflow } from 'lucide-react';
import { useCallback, useEffect, useState, type DragEvent } from 'react';
import '@xyflow/react/dist/style.css';

export const steps = [
  { id: 'source', label: 'Video source', caption: 'Read video frames', category: 'Input', Icon: Camera },
  { id: 'motion', label: 'Motion trigger', caption: 'Detect changes in a region', category: 'Trigger', Icon: Activity },
  { id: 'review', label: 'Evidence review', caption: 'Evaluate captured frames', category: 'Review', Icon: Sparkles },
  { id: 'alert', label: 'In-app alert', caption: 'Display a matched event', category: 'Action', Icon: Bell },
] as const;

export type StepId = typeof steps[number]['id'];
type WorkflowNode = Node<{ step: StepId; vertical: boolean }, 'workflowStep'>;
const defaultEdges = steps.slice(1).map(({id}, index) => ({
  id: `${steps[index].id}-${id}`, source: steps[index].id, target: id,
}));

function WorkflowStep({data, selected}: NodeProps<WorkflowNode>) {
  const step = steps.find(item => item.id === data.step)!;
  return <div className={`lw-node${selected ? ' lw-node-selected' : ''}`} data-step={step.id}>
    {step.id !== 'source' && <Handle type="target" position={data.vertical ? Position.Top : Position.Left}/>}
    <span className="lw-node-top"><span className="lw-node-icon"><step.Icon size={17} aria-hidden="true"/></span>{step.category}</span>
    <strong>{step.label}</strong>
    <small>{step.caption}</small>
    {step.id !== 'alert' && <Handle type="source" position={data.vertical ? Position.Bottom : Position.Right}/>}
  </div>;
}

const nodeTypes = { workflowStep: WorkflowStep };

interface Props {
  onReady: (ready: boolean) => void;
  locked: boolean;
  activeStep: StepId;
  onInspect: (step: StepId) => void;
}

function Canvas({onReady, locked, activeStep, onInspect}: Props) {
  const [template] = useState<WorkflowNode[]>(() => {
    const vertical = window.matchMedia('(max-width: 600px)').matches;
    return steps.map(({id}, index) => ({
      id, type: 'workflowStep', data: {step: id, vertical},
      position: vertical ? {x: 65, y: index * 126} : {x: index * 212, y: 65},
    }));
  });
  const [nodes, setNodes, onNodesChange] = useNodesState(template);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(defaultEdges);
  const [selected, setSelected] = useState<StepId | null>(null);
  const updateSelection = useCallback(({nodes: selection}: {nodes: WorkflowNode[]}) => {
    const step = selection[0]?.data.step ?? null;
    setSelected(step);
    if (step) onInspect(step);
  }, [onInspect]);
  const {screenToFlowPosition, fitView} = useReactFlow();
  const connected = nodes.length === steps.length && defaultEdges.every(link =>
    edges.some(edge => edge.source === link.source && edge.target === link.target));
  useEffect(() => onReady(connected), [connected, onReady]);

  function addStep(id: StepId, position?: XYPosition) {
    const node = template.find(item => item.id === id)!;
    setNodes(current => current.some(node => node.id === id) ? current :
      [...current, {...node, position: position ?? node.position}]);
  }

  function removeSelected() {
    setNodes(current => current.filter(node => node.id !== selected));
    setEdges(current => current.filter(edge => edge.source !== selected && edge.target !== selected));
    setSelected(null);
  }

  function restore() {
    setNodes(template);
    setEdges(defaultEdges);
    setSelected(null);
    void fitView({nodes: template, padding: 0.15, maxZoom: 1.12});
  }

  function drop(event: DragEvent) {
    event.preventDefault();
    const step = steps.find(item => item.id === event.dataTransfer.getData('text/plain'));
    if (!locked && step) addStep(step.id, screenToFlowPosition({x: event.clientX, y: event.clientY}));
  }

  function validLink(connection: Pick<Connection, 'source' | 'target'>) {
    return !locked && defaultEdges.some(link => link.source === connection.source && link.target === connection.target);
  }

  return <section className="lw-card lw-workflow" aria-labelledby="lw-graph-title">
    <div className="lw-card-heading">
      <h2 id="lw-graph-title"><Workflow size={17} aria-hidden="true"/> Workflow canvas</h2>
      <button className="lw-button" type="button" onClick={restore} disabled={locked}>Restore template</button>
    </div>
    <div className="lw-palette" aria-label="Node palette">
      {steps.map(({id, label, Icon}) => {
        const exists = nodes.some(node => node.id === id);
        return <button key={id} type="button" draggable={!locked && !exists}
          onDragStart={event => event.dataTransfer.setData('text/plain', id)}
          onClick={() => exists ? onInspect(id) : addStep(id)} disabled={locked && !exists}
          aria-pressed={exists ? activeStep === id : undefined}
          title={exists ? `Edit ${label.toLowerCase()}` : `Add ${label.toLowerCase()}`}>
          {exists ? <Icon size={15} aria-hidden="true"/> : <Plus size={15} aria-hidden="true"/>}{label}
        </button>;
      })}
    </div>
    <div className="lw-graph">
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange} isValidConnection={validLink}
        onConnect={connection => setEdges(current => addEdge(connection, current))}
        onSelectionChange={updateSelection}
        onDragOver={event => { if (!locked) event.preventDefault(); }} onDrop={drop}
        fitView fitViewOptions={{padding: 0.15, maxZoom: 1.12}} minZoom={0.2} maxZoom={1.5}
        deleteKeyCode={locked ? null : ['Backspace', 'Delete']} nodesDraggable={!locked} nodesConnectable={!locked}>
        <Background gap={18} size={1.2} className="lw-grid-background"/>
        <Controls showInteractive={false}/>
      </ReactFlow>
    </div>
    <div className="lw-graph-footer">
      <span className="lw-graph-status" data-connected={connected} role="status"><span aria-hidden="true"/>{connected ? '4 steps connected' : 'Connect Source → Motion → Review → Alert to run.'}</span>
      <button className="lw-button" type="button" disabled={!selected || locked} onClick={removeSelected}>Remove selected node</button>
    </div>
  </section>;
}

export default function WorkflowCanvas(props: Props) {
  return <ReactFlowProvider><Canvas {...props}/></ReactFlowProvider>;
}
