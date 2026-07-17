export default function Dashboard() {
  return (
    <div>
      <h1 className="text-xl font-semibold mb-4">Дашборд</h1>
      <div className="grid grid-cols-3 gap-4">
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-sm text-slate-500">Завдання на сьогодні</div>
          <div className="text-2xl font-semibold mt-1">0</div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-sm text-slate-500">Нові ліди</div>
          <div className="text-2xl font-semibold mt-1">0</div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-sm text-slate-500">Активні угоди</div>
          <div className="text-2xl font-semibold mt-1">0</div>
        </div>
      </div>
    </div>
  );
}
