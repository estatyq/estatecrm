import { Outlet, NavLink } from 'react-router-dom';

const navItems = [
  { to: '/dashboard', label: 'Дашборд', icon: '📊' },
  { to: '/clients', label: 'Клієнти', icon: '👥' },
  { to: '/properties', label: "Об'єкти", icon: '🏠' },
  { to: '/deals', label: 'Угоди', icon: '🤝' },
  { to: '/tasks', label: 'Завдання', icon: '☎' },
  { to: '/team', label: 'Команда', icon: '👤' },
  { to: '/settings', label: 'Налаштування', icon: '⚙' },
];

export default function Layout() {
  return (
    <div className="flex h-full">
      <aside className="w-60 shrink-0 border-r border-slate-200 bg-white flex flex-col">
        <div className="h-14 flex items-center px-4 border-b border-slate-200 font-semibold">
          Mapest CRM
        </div>
        <nav className="flex-1 p-2 space-y-1">
          {navItems.map((it) => (
            <NavLink
              key={it.to}
              to={it.to}
              className={({ isActive }) =>
                `flex items-center gap-3 px-3 py-2 rounded-md text-sm ${
                  isActive ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'
                }`
              }
            >
              <span className="w-5 text-center">{it.icon}</span>
              {it.label}
            </NavLink>
          ))}
        </nav>
      </aside>
      <main className="flex-1 overflow-auto">
        <div className="h-14 border-b border-slate-200 bg-white flex items-center px-6 text-sm text-slate-500">
          Agency placeholder
        </div>
        <div className="p-6">
          <Outlet />
        </div>
      </main>
    </div>
  );
}
