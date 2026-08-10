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

观察者模式：属于行为型模式，建立一对多依赖，被观察者状态变化时自动通知所有观察者，实现发布订阅、模块松耦合

 抽象工厂模式：创建型模式，提供一套接口，用于创建一系列相关或相互依赖的产品族，无需指定具体产品类，适合成套对象统一创建。

---------

今天主要休息

---------

**状态模式**允许对象依据自身内部状态改变行为，消除大量 if-else 分支，将不同状态的逻辑拆分独立类；**适配器模式**充当转换中间层，适配两个接口不兼容的类，无需修改原有代码即可实现协同工作；**备忘录模式**在不破坏封装的前提下捕获对象内部状态，保存快照，方便后续实现状态回滚撤销。

---------

**组合模式**：整体‑部分一致对待，叶子节点和容器实现同一接口，统一遍历。

**迭代器模式**：把集合遍历逻辑抽离到迭代器，集合不暴露内部结构。(原来是太常见了，编程语言直接内置了)

**单例模式**：保证一个类全局只有**一个实例**，提供全局访问点。

**桥接模式**：分离抽象与实现，两者可以独立扩展，避免类爆炸。

**命令模式**：把请求封装成对象，可做撤销、排队、日志记录。

```c++
#include <iostream>
#include <vector>
#include <memory>
#include <iterator>

//===================== 1.组合模式 =====================
class Component {
public:
    virtual void show() = 0;
    virtual ~Component() = default;
};

//叶子节点 文件
class FileNode : public Component {
private:
    std::string name;
public:
    FileNode(std::string n) : name(std::move(n)) {}
    void show() override {
        std::cout << "文件:" << name << "\n";
    }
};

//容器节点 文件夹
class FolderNode : public Component {
private:
    std::string name;
    std::vector<std::unique_ptr<Component>> children;
public:
    FolderNode(std::string n) : name(std::move(n)) {}
    void add(std::unique_ptr<Component> c) {
        children.push_back(std::move(c));
    }
    void show() override {
        std::cout << "文件夹:" << name << "\n";
        for(auto& child : children) {
            child->show();
        }
    }
};

//===================== 2.迭代器模式 =====================
template<typename T>
class MyIterator {
private:
    typename std::vector<T>::iterator it;
public:
    explicit MyIterator(typename std::vector<T>::iterator i) : it(i) {}
    T& operator*() { return *it; }
    MyIterator& operator++() { ++it; return *this; }
    bool operator!=(const MyIterator& other) const { return it != other.it; }
};

template<typename T>
class MyCollection {
private:
    std::vector<T> data;
public:
    void add(const T& val) { data.push_back(val); }
    MyIterator<T> begin() { return MyIterator<T>(data.begin()); }
    MyIterator<T> end()   { return MyIterator<T>(data.end()); }
};

//===================== 3.单例模式（饿汉） =====================
class Singleton {
private:
    Singleton() = default;
    static Singleton instance;
public:
    Singleton(const Singleton&) = delete;
    Singleton& operator=(const Singleton&) = delete;
    static Singleton& getInstance() {
        return instance;
    }
};
Singleton Singleton::instance;

//===================== 4.桥接模式 =====================
class Color {
public:
    virtual void paint() = 0;
    virtual ~Color() = default;
};

class Red : public Color {
public:
    void paint() override { std::cout << "红色\n"; }
};

class Shape {
protected:
    std::unique_ptr<Color> color;
public:
    explicit Shape(std::unique_ptr<Color> c) : color(std::move(c)) {}
    virtual void draw() = 0;
    virtual ~Shape() = default;
};

class Circle : public Shape {
public:
    using Shape::Shape;
    void draw() override {
        color->paint();
        std::cout << "画圆形\n";
    }
};

//===================== 5.命令模式 =====================
class Command {
public:
    virtual void execute() = 0;
    virtual ~Command() = default;
};

class LightOnCommand : public Command {
public:
    void execute() override {
        std::cout << "开灯\n";
    }
};

class Invoker {
private:
    std::unique_ptr<Command> cmd;
public:
    void setCmd(std::unique_ptr<Command> c) { cmd = std::move(c); }
    void run() { cmd->execute(); }
};

//===================== 测试入口 =====================
int main()
{
    //组合模式
    auto root = std::make_unique<FolderNode>("root");
    root->add(std::make_unique<FileNode>("a.txt"));
    root->show();

    //迭代器模式
    MyCollection<std::string> coll;
    coll.add("item1");
    for(auto iter = coll.begin(); iter != coll.end(); ++iter){
        std::cout << *iter << "\n";
    }

    //单例模式
    Singleton& s1 = Singleton::getInstance();
    Singleton& s2 = Singleton::getInstance();
    std::cout << (&s1 == &s2) << "\n";

    //桥接模式
    auto circle = std::make_unique<Circle>(std::make_unique<Red>());
    circle->draw();

    //命令模式
    Invoker inv;
    inv.setCmd(std::make_unique<LightOnCommand>());
    inv.run();

    return 0;
}
```

---------

**职责链模式**属于行为型模式，将多个处理对象连成一条链，请求沿着链依次传递，直到有对象处理该请求，实现请求发送者与接收者解耦，适合多级审批、条件过滤场景；

**中介者模式**同样是行为型模式，用一个中介对象封装多个对象之间的复杂交互，各个对象不再直接互相调用，全部通过中介者通信，降低多对象之间的耦合，适合组件多、交互复杂的场景。

---------

今日休息~

---------

享元模式通过工厂复用共享对象、分离内外状态，解决大量重复对象内存占用问题；

解释器模式针对自定义文法构建语法树，实现表达式解析，适合小型规则语言；

访问者模式将数据结构和操作解耦，在不修改元素类的前提下扩展访问逻辑，适合结构稳定但操作多变的场景。

**最后一章大杂烩（很有意思！） 完结√**

---------

