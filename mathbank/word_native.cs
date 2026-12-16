// One private, short-lived Word session. Only the anonymous stdin pipe accepts work.
// Compiled with Windows' .NET Framework csc. No Office interop assemblies needed.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class BioBankWord
{
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int id);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hwnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int count);

    private static readonly DateTime started = DateTime.UtcNow;
    private static string input;

    private static IntPtr window;
    private static volatile int owner;

    // Only the newly opened, hidden document with the unique random filename
    // can establish ownership. Word runs via COM, not as a child of this EXE.
    private static bool IsPrivate(Process process, IntPtr hwnd)
    {
        int id;
        GetWindowThreadProcessId(hwnd, out id);
        if (id != process.Id || process.HasExited || process.StartTime.ToUniversalTime() < started ||
            !String.Equals(process.ProcessName, "WINWORD", StringComparison.OrdinalIgnoreCase) ||
            IsWindowVisible(hwnd))
            return false;
        StringBuilder caption = new StringBuilder(1024);
        GetWindowText(hwnd, caption, caption.Capacity);
        return caption.ToString().IndexOf(Path.GetFileNameWithoutExtension(input),
                                          StringComparison.OrdinalIgnoreCase) >= 0;
    }

    private static void OnTimeout(object state)
    {
        // A second ownership check protects sessions that have become visible
        // while an Office call is blocked. Never enumerate or quit desktop Word.
        try
        {
            int id = owner;
            if (id > 0)
            {
                using (Process worker = Process.GetProcessById(id))
                {
                    if (IsPrivate(worker, window) && worker.MainWindowHandle == IntPtr.Zero)
                        worker.Kill();
                }
            }
        }
        catch { }
        Environment.Exit(124);
    }

    [STAThread]
    private static int Main()
    {
        using (var watchdog = new Timer(OnTimeout, null, 15000, Timeout.Infinite))
        {
            try { Run(watchdog); return 0; }
            catch (Exception error)
            {
                Console.Error.WriteLine(error.GetType().Name + " 0x" + error.HResult.ToString("X8"));
                return 1;
            }
        }
    }

    private static void Run(Timer watchdog)
    {
        // Create a dedicated SingleUse server. Attaching to the running object
        // table would reuse an interactive Word instance.
        dynamic app = Activator.CreateInstance(Type.GetTypeFromProgID("Word.Application", true));
        if (app.Visible || app.Documents.Count != 0) throw new InvalidOperationException();
        try
        {
            app.DisplayAlerts = 0;
            app.AutomationSecurity = 3; // msoAutomationSecurityForceDisable, this session only
            watchdog.Change(Timeout.Infinite, Timeout.Infinite);
            Console.WriteLine("ready");
            string request;
            // The Python owner closes the pipe on idle, server exit or crash.
            while ((request = Console.ReadLine()) != null)
            {
                Guid key;
                if (!Guid.TryParseExact(request, "N", out key)) throw new InvalidDataException();
                watchdog.Change(15000, Timeout.Infinite);
                if (app.Visible || app.Documents.Count != 0) throw new InvalidOperationException();
                input = Path.Combine(Environment.CurrentDirectory, key.ToString("N") + ".docx");
                Print((object)app, Path.ChangeExtension(input, ".pdf"));
                watchdog.Change(Timeout.Infinite, Timeout.Infinite);
                Console.WriteLine(request);
            }
        }
        finally
        {
            watchdog.Change(3000, Timeout.Infinite);
            if (!app.Visible && app.Documents.Count == 0) app.Quit(0);
        }
    }

    private static void Print(dynamic app, string pdf)
    {
        dynamic document = null;
        try
        {
            document = app.Documents.Open(input, ConfirmConversions:false, ReadOnly:true,
                AddToRecentFiles:false, Visible:false, OpenAndRepair:false, NoEncodingDialog:true);
            if (!document.ReadOnly || !String.Equals(document.FullName, input, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException();

            window = new IntPtr((int)document.ActiveWindow.Hwnd);
            int id;
            GetWindowThreadProcessId(window, out id);
            using (Process worker = Process.GetProcessById(id))
            {
                // Process.MainWindowHandle may belong to an Office add-in.
                // Validate the exact Word document and its hidden application here.
                // The watchdog separately requires a process with no visible UI.
                if (app.Visible || app.Documents.Count != 1 || !IsPrivate(worker, window))
                    throw new InvalidOperationException();
            }
            owner = id;
            document.Repaginate();
            document.Fields.Update();
            try
            {
                document.ExportAsFixedFormat2(pdf, 17, OpenAfterExport:false, OptimizeFor:0,
                    IncludeDocProps:false, KeepIRM:false, CreateBookmarks:0, DocStructureTags:true,
                    BitmapMissingFonts:true, UseISO19005_1:false, OptimizeForImageQuality:true);
            }
            catch (Microsoft.CSharp.RuntimeBinder.RuntimeBinderException)
            {
                // Earlier Word editions have only the original print API.
                document.ExportAsFixedFormat(pdf, 17, OpenAfterExport:false, OptimizeFor:0,
                    IncludeDocProps:false, KeepIRM:false, CreateBookmarks:0, DocStructureTags:true,
                    BitmapMissingFonts:true, UseISO19005_1:false);
            }
        }
        finally
        {
            try { if (document != null) document.Close(0); }
            finally { owner = 0; }
        }
    }
}
