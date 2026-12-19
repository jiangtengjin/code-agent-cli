/**
 * Source is embedded in the bundle so a packaged CLI compiles only this launcher,
 * never code supplied by the workspace. Windows 10+ x64, .NET Framework 4.x.
 * The host process owns the only Job handle. Inheritable handles are allow-listed.
 */
export const windowsLauncher = String.raw`
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

class Launcher {
    [StructLayout(LayoutKind.Sequential)]
    struct Startup {
        public int size;
        public IntPtr reserved,desktop,title;
        public int x,y,width,height,cols,rows,fill,flags;
        public short window,reservedSize;
        public IntPtr reservedBytes,input,output,error,attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Handles { public IntPtr process, thread; public int pid, tid; }
    [StructLayout(LayoutKind.Sequential)]
    struct Security { public IntPtr sid, capabilities; public uint count,reserved; }

    [DllImport("kernelbase.dll", CharSet=CharSet.Unicode, ExactSpelling=true,SetLastError=true)]
    static extern bool DeriveCapabilitySidsFromName(string name,out IntPtr groups,out int groupCount,out IntPtr caps,out int count);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int CreateAppContainerProfile(string name,string display,string description,IntPtr caps,int count,out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int DeleteAppContainerProfile(string name);
    static string Profile { get { return "CodeAgent."+Path.GetFileName(Environment.CurrentDirectory); } }
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr CreateJobObjectW(IntPtr security,IntPtr name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job,int kind,byte[] buffer,int size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list,int flags,IntPtr key,IntPtr value,IntPtr size,IntPtr prev,IntPtr ret);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool CreateProcessW(string exe,StringBuilder command,IntPtr pa,IntPtr ta,bool inherit,int flags,IntPtr env,string cwd,ref Startup startup,out Handles handles);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetHandleInformation(IntPtr handle,int mask,int flags);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr OpenProcess(int access,bool inherit,int pid);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern int WaitForMultipleObjects(int count,IntPtr[] handles,bool all,uint timeout);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetExitCodeProcess(IntPtr handle,out int code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    static void Check(bool success) {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    // Each attribute buffer remains live through CreateProcess; this helper is single use.
    static void Attribute(IntPtr list,int key,object value) {
        int size=Marshal.SizeOf(value);
        var ptr=Marshal.AllocHGlobal(size);
        Marshal.StructureToPtr(value,ptr,false);
        Check(UpdateProcThreadAttribute(list,0,(IntPtr)key,ptr,(IntPtr)size,IntPtr.Zero,IntPtr.Zero));
    }
    static void Grant(string directory,SecurityIdentifier sid, FileSystemRights rights) {
        var acl=Directory.GetAccessControl(directory);
        acl.AddAccessRule(new FileSystemAccessRule(sid,rights,
            InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit,PropagationFlags.None,AccessControlType.Allow));
        Directory.SetAccessControl(directory,acl);
    }
    static string stage="parent";
    static int Run(string[] args) {
        if(IntPtr.Size!=8) throw new InvalidOperationException();
        var parent=OpenProcess(0x100000,false,int.Parse(args[0]));
        Check(parent!=IntPtr.Zero);
        var root=Environment.CurrentDirectory;
        var workspace=Path.Combine(root,"work");
        var runtime=Path.Combine(root,"runtime");
        var temp=Path.Combine(root,"temp");
        var sec=new Security();
        stage="profile";
        Marshal.ThrowExceptionForHR(CreateAppContainerProfile(Profile,Profile,Profile,IntPtr.Zero,0,out sec.sid));
        stage="registry";
        IntPtr groups, caps;
        int groupCount,count;
        // libuv initializes Winsock from the OS registry even for offline processes.
        Check(DeriveCapabilitySidsFromName("registryRead",out groups,out groupCount,out caps,out count) && count==1);
        sec.capabilities=Marshal.AllocHGlobal(16);
        Marshal.WriteIntPtr(sec.capabilities,Marshal.ReadIntPtr(caps));
        Marshal.WriteInt64(sec.capabilities,8,4); // SE_GROUP_ENABLED
        sec.count=1;
        stage="access";
        var sid=new SecurityIdentifier(sec.sid);
        Grant(runtime,sid,FileSystemRights.ReadAndExecute);
        Grant(workspace,sid,FileSystemRights.Modify);
        Grant(temp,sid,FileSystemRights.Modify);

        stage="job";
        var job=CreateJobObjectW(IntPtr.Zero,IntPtr.Zero);
        Check(job!=IntPtr.Zero);
        try {
            // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on x64: LimitFlags at 16, ActiveProcessLimit at 40.
            var limits=new byte[144];
            BitConverter.GetBytes(0x2008).CopyTo(limits,16); // kill on close, active process limit
            BitConverter.GetBytes(32).CopyTo(limits,40);
            Check(SetInformationJobObject(job,9,limits,limits.Length));
            stage="attributes";
            var si=new Startup();
            si.size=Marshal.SizeOf(si);
            si.flags=0x100; // STARTF_USESTDHANDLES
            si.input=GetStdHandle(-10);
            si.output=GetStdHandle(-11);
            si.error=GetStdHandle(-12);
            IntPtr size=IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero,4,0,ref size);
            si.attributes=Marshal.AllocHGlobal(size);
            Check(InitializeProcThreadAttributeList(si.attributes,4,0,ref size));
            Attribute(si.attributes,0x20009,sec); // No network capabilities
            Attribute(si.attributes,0x2000f,1);   // ALL_APPLICATION_PACKAGES_OPT_OUT (LPAC)
            Attribute(si.attributes,0x2000d,job); // Associate before first instruction
            IntPtr[] handles={si.input,si.output,si.error};
            foreach (var h in handles) Check(SetHandleInformation(h,1,1));
            IntPtr inherited=Marshal.AllocHGlobal(3*IntPtr.Size);
            Marshal.Copy(handles,0,inherited,3);
            Check(UpdateProcThreadAttribute(si.attributes,0,(IntPtr)0x20002,inherited,(IntPtr)(3*IntPtr.Size),IntPtr.Zero,IntPtr.Zero));

            var exe=Path.Combine(runtime,"node.exe");
            var cmd=new StringBuilder("\""+exe+"\" --preserve-symlinks-main --preserve-symlinks "+args[2]);
            var env=Marshal.StringToHGlobalUni("APPDATA="+temp+"\0LOCALAPPDATA="+temp+"\0PATH="+runtime+"\0SystemRoot="+Environment.GetEnvironmentVariable("SystemRoot")+
                "\0TEMP="+temp+"\0TMP="+temp+"\0USERPROFILE="+temp+"\0");
            Handles process;
            stage="process";
            Check(CreateProcessW(exe,cmd,IntPtr.Zero,IntPtr.Zero,true,0x08080400,env,args[1],ref si,out process));
            CloseHandle(process.thread);
            int exit;
            if(WaitForMultipleObjects(2,new IntPtr[]{process.process,parent},false,uint.MaxValue)!=0) return 1;
            Check(GetExitCodeProcess(process.process,out exit));
            CloseHandle(process.process);
            return exit;
        } finally {
            CloseHandle(job);
            CloseHandle(parent);
        }
    }

    public static int Main(string[] args) {
        try { return args.Length==0 ? 0 : Run(args); }
        catch (Exception error) {
            var native=error as Win32Exception;
            Console.Error.WriteLine("SANDBOX_UNAVAILABLE "+stage+" ("+(native==null?error.HResult:native.NativeErrorCode)+")");
            return 253;
        } finally { DeleteAppContainerProfile(Profile); }
    }
}
`;
