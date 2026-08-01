实习中的一些额外学习感悟记录到这里

实习中对团队合作有感，近期两周回顾一下软件工程以及设计模式相关内容，《大话设计模式》这一本书新版推荐给大家

敏捷开发的思想，通过重构改善既有代码的设计.抽象类往往都是通过重构得来的
装箱拆箱要考虑到资源消耗问题，为使用泛型时不必对元素进行装箱
![alt text](intern.assets/image.png)

学习了简单工厂模式，也算是比较贴合的理解了面向对象的编程

---------

软件工程师的一种普遍共识：静态类型的运用对于构建和维护大型软件系统至关重要

迭代并非试图从始至终完美地解决一个问题，而是尽快得出一个粗略的解决方案，然后稳步对其进行优化和改进，这样你就有时间在必要时舍弃方案并重新返工。

**主动抵制单独处理特殊情况的诱惑**

策略模式:简化了单元测试，因为每个算法都有自己的类，可以通过自己的接口单独测试

单一职责原则:如果你能够想到多于一个的动机去改变一个类，那么这个类就具有多于一个的职责就应该考虑类的职责分离。

---------

开放封闭原则：新增功能：**扩展**类 / 接口，不改动原有代码

优点：原有代码稳定，避免改出 bug，易维护

依赖倒转:子类可以完全替换父类，程序运行无异常

- 子类不能破坏父类原有逻辑、入参、返回值约束
- 所有使用父类的地方，换成子类不用修改代码

里氏代换原则：高层、底层模块都依赖**抽象（接口 / 抽象类）**，不依赖具体实现

1. 高层模块不依赖底层实现
2. 抽象不依赖细节，细节依赖抽象

- 作用：解耦，更换底层实现不用修改上层业务



三条原则层层递进，核心目标统一：**解耦、易扩展、减少改 bug**。脱离任意一条，另外两条都会很难落地。

---------

装饰模式：相比继承的静态扩展，装饰器多层叠加灵活解耦；装饰类和被装饰类实现同一接口，对外调用无感知，适合功能按需增减场景。

代理模式：代理作为中间层，可做权限校验、延迟加载、日志记录等附加操作；静态代理写死类，动态代理更通用，只对外暴露真实对象能力，隐藏复杂细节。

软件工程中的可变性和不可变性：不可变性是**防御式编程**核心手段，能简化程序逻辑，减少隐性缺陷

---------

工厂模式统一封装对象创建流程，将创建与业务代码解耦，适合批量标准化生成实例，原型模式则通过克隆已有对象快速生成副本，降低复杂构造的性能消耗，二者都简化对象实例化逻辑，还可组合使用，工厂缓存原型再克隆产出对象，区别在于工厂从零构建新对象，原型复制现有对象，使用时需留意**深浅拷贝**的数据隐患

---------

模板方法：定义算法骨架，延迟步骤实现到子类；固定流程，可变逻辑交由子类重写。

迪米特法则：最少知识原则。类只和直接朋友通信，减少对象间依赖，降低耦合。

抽象函数与表示不变量：抽象函数声明规范、无实现；不变量是运行期间恒定不变的约束，保障程序逻辑稳定。

接口，泛型与枚举：接口定义行为契约；泛型实现类型复用、消除类型转换；枚举封装有限固定常量。

```c#
// 枚举
public enum JobType
{
    Developer, Tester
}

// 接口：行为契约
public interface IWorker
{
    void Work();
}

// 模板方法父类（包含抽象方法 + 不变量）
public abstract class WorkerBase : IWorker
{
    // 不变量：每日工作时长固定8小时
    protected const int WorkHour = 8;

    // 模板方法：固定执行骨架
    public void Work()
    {
        MorningTask();
        CoreTask(); // 抽象，子类实现
        AfternoonTask();
    }

    protected void MorningTask()
    {
        Console.WriteLine($"晨会，工作时长基准：{WorkHour}h");
    }
    protected abstract void CoreTask(); //抽象函数

    protected void AfternoonTask()
    {
        Console.WriteLine("整理日报");
    }
}

// 子类实现模板方法
public class DevWorker : WorkerBase
{
    protected override void CoreTask()
    {
        Console.WriteLine("编写代码");
    }
}

// 泛型工具类
public class WorkManager<T> where T : WorkerBase
{
    // 遵循迪米特法则：只接收WorkerBase，不依赖内部细节
    public void StartWork(T worker)
    {
        worker.Work();
    }
}

// 调用
class Program
{
    static void Main()
    {
        var dev = new DevWorker();
        var manager = new WorkManager<DevWorker>();
        manager.StartWork(dev);
    }
}
```



---------

外观模式:简化客户端调用，解耦客户端与多个子系统

```c#
//子系统
public class Cpu{}
public class Disk{}
//外观类
public class ComputerFacade{
    private Cpu cpu;
    private Disk disk;
    public void Start(){
        cpu.PowerOn();
        Disk.Load();
    }
}
//客户端只调用ComputerFacade.Start()
```

建造者模式:分步创建对象，精细控制构建过程,分离构造与表示，相同流程创建不同实例

---------



